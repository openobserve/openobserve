// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

//! The place a record's own dimensions single out, when it names none of its service's places.

use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    sync::Mutex,
};

use config::{
    meta::{
        correlation::{FieldAlias, ServiceIdentityConfig},
        service_identity::{service_key, service_key_spellings},
        stream::StreamType,
    },
    utils::{
        json,
        sql::{quote_identifier, quote_sql_string},
    },
};
use sha2::{Digest, Sha256};

use super::{
    Answer, Fields, Lookups, MAX_SERVICES, Record, SERVICE_DIMENSION, StreamSource, alias_value,
    aliases, equals, held,
};
#[cfg(feature = "enterprise")]
use super::{CACHE, Live, Reader};

// Streams one place is read through, and how many alike ones come before the others.
const PLACE_STREAMS: usize = 4;
const ALIKE_STREAMS: usize = 2;
#[cfg(feature = "enterprise")]
const MAX_PLACES: usize = 8;

type TypedStream = (StreamType, String);

/// A place a service runs at, with the streams its registry rows there list.
pub(super) struct Place {
    /// Location values by semantic id, in their stored form.
    pub(super) dims: BTreeMap<String, String>,
    pub(super) streams: HashSet<TypedStream>,
}

impl Place {
    /// Whether `value` is, or may be, this place's `id`.
    fn admits(&self, id: &str, value: &str) -> bool {
        self.dims
            .get(id)
            .is_none_or(|known| *known == value.trim().to_lowercase())
    }
}

/// A stream that tells places apart and holds a dimension of the record.
struct PlaceStream<'a> {
    stream: &'a TypedStream,
    fields: &'a Fields,
    /// The location ids it carries.
    ids: Vec<&'a str>,
    /// The record dimensions it carries, with the condition each matches by and the row's value.
    evidence: Vec<(usize, String, String)>,
}

impl<'a> PlaceStream<'a> {
    fn of(
        stream: &'a TypedStream,
        fields: &'a Fields,
        record: &Record,
        places: &'a [Place],
        groups: &[FieldAlias],
    ) -> Option<Self> {
        let known: BTreeSet<&str> = places
            .iter()
            .flat_map(|place| place.dims.keys().map(String::as_str))
            .collect();
        let ids: Vec<&str> = known
            .into_iter()
            .filter(|id| !aliases(groups, id, fields).is_empty())
            .collect();
        let seen: BTreeSet<Vec<Option<&String>>> = places
            .iter()
            .map(|place| ids.iter().map(|id| place.dims.get(*id)).collect())
            .collect();
        let evidence: Vec<(usize, String, String)> = record
            .evidence
            .iter()
            .enumerate()
            .filter_map(|(dim, (group, value))| {
                let matches = equals(groups, group, value, fields)?;
                Some((dim, matches, alias_value(groups, group, fields)?))
            })
            .collect();
        (seen.len() > 1 && !evidence.is_empty()).then_some(Self {
            stream,
            fields,
            ids,
            evidence,
        })
    }

    /// Counts, per place, the rows matching each record dimension the stream carries, and the
    /// service's own rows that set it at all.
    fn sql(&self, places: &[Place], service: &str, groups: &[FieldAlias]) -> Option<String> {
        let values = self
            .ids
            .iter()
            .map(|id| alias_value(groups, id, self.fields))
            .collect::<Option<Vec<_>>>()?;
        let mut columns = Vec::new();
        let mut filters = Vec::new();
        for (i, (id, value)) in self.ids.iter().zip(&values).enumerate() {
            columns.push(format!("{value} AS p{i}"));
            // Filtering by a dimension one place lacks would hide that place's rows.
            if places.iter().any(|place| !place.dims.contains_key(*id)) {
                continue;
            }
            let spellings: BTreeSet<String> = places
                .iter()
                .filter_map(|place| place.dims.get(*id))
                .map(|known| quote_sql_string(known))
                .collect();
            let spellings: Vec<String> = spellings.into_iter().collect();
            filters.push(format!(
                "LOWER(TRIM({value})) IN ({})",
                spellings.join(", ")
            ));
        }
        let own = alias_value(groups, SERVICE_DIMENSION, self.fields).map(|name| {
            let spellings: Vec<String> = service_key_spellings(&service_key(service))
                .iter()
                .map(|spelling| quote_sql_string(spelling))
                .collect();
            format!("LOWER(TRIM({name})) IN ({}) AND ", spellings.join(", "))
        });
        let own = own.unwrap_or_default();
        let mut counted = Vec::new();
        for (i, (_, matches, value)) in self.evidence.iter().enumerate() {
            let reports = format!("({own}{value} <> '')");
            columns.push(format!("COUNT(CASE WHEN {matches} THEN 1 END) AS d{i}"));
            columns.push(format!("COUNT(CASE WHEN {reports} THEN 1 END) AS r{i}"));
            counted.extend([matches.clone(), reports]);
        }
        filters.push(format!("({})", counted.join(" OR ")));
        Some(format!(
            "SELECT {} FROM {} WHERE {} GROUP BY {} LIMIT {}",
            columns.join(", "),
            quote_identifier(&self.stream.1),
            filters.join(" AND "),
            values.join(", "),
            MAX_SERVICES + 1
        ))
    }
}

/// What the streams read say about one record dimension.
#[derive(Default)]
struct Seen<'a> {
    /// Each place that shows the record's value, with the streams that did.
    shown: BTreeMap<usize, HashSet<&'a TypedStream>>,
    /// Where the service reports any value, and in which stream.
    reported: HashSet<(usize, &'a TypedStream)>,
}

/// The one of `places` whose streams, of those `reader` may read, hold the record's own values.
#[cfg(feature = "enterprise")]
pub(super) async fn place_for_record(
    org_id: &str,
    reader: Reader<'_>,
    dims: &HashMap<String, String>,
    places: Vec<o2_enterprise::enterprise::service_streams::ServicePlace>,
    window: (i64, i64),
    groups: &[FieldAlias],
) -> Option<Answer> {
    if !(2..=MAX_PLACES).contains(&places.len()) {
        return None;
    }
    search_service::gate::check_org_search_allowed(org_id).ok()?;
    let mut places: Vec<Place> = places
        .into_iter()
        .map(|place| Place {
            dims: place.location,
            streams: place.streams.into_iter().collect(),
        })
        .collect();
    if let Reader::User(user_id) = reader {
        let wanted = places.iter().flat_map(|p| p.streams.iter().cloned());
        let readable = readable_typed_streams(org_id, user_id, wanted.collect()).await?;
        for place in &mut places {
            place.streams.retain(|stream| readable.contains(stream));
        }
    }
    resolve_place(
        &CACHE,
        &Live::new(org_id),
        org_id,
        dims,
        &places,
        window,
        groups,
    )
    .await
}

/// Those of `streams` the user may read, checked in one batch; `None` when the check fails.
#[cfg(feature = "enterprise")]
async fn readable_typed_streams(
    org_id: &str,
    user_id: &str,
    streams: HashSet<TypedStream>,
) -> Option<HashSet<TypedStream>> {
    use config::meta::service_streams::{RelatedStreams, StreamInfo};
    let of = |wanted: StreamType| -> Vec<StreamInfo> {
        streams
            .iter()
            .filter(|(kind, _)| *kind == wanted)
            .map(|(kind, name)| StreamInfo::with_type(name.clone(), *kind))
            .collect()
    };
    let related = RelatedStreams {
        logs: of(StreamType::Logs),
        traces: of(StreamType::Traces),
        metrics: of(StreamType::Metrics),
        profiles: vec![],
    };
    let checker = crate::authz::active_checker();
    let site = crate::authz::list::SITE_SERVICE_STREAMS_CORRELATE;
    let kept =
        crate::authz::readable_related_streams(checker.as_ref(), site, user_id, org_id, related)
            .await
            .ok()?;
    let kept = [kept.logs, kept.traces, kept.metrics].into_iter().flatten();
    Some(kept.map(|s| (s.stream_type, s.stream_name)).collect())
}

/// The location values, as the streams spell them, of the one place of the service in `dims`
/// holding the record's own values; cached like the service [`vote`].
pub(super) async fn resolve_place(
    cache: &Mutex<Lookups>,
    source: &impl StreamSource,
    org: &str,
    dims: &HashMap<String, String>,
    places: &[Place],
    window: (i64, i64),
    groups: &[FieldAlias],
) -> Option<Answer> {
    let service = dims.get(SERVICE_DIMENSION).map_or("", String::as_str);
    let mut record = Record::of(dims, &ServiceIdentityConfig::default(), groups);
    record
        .evidence
        .retain(|(id, _)| !places.iter().any(|place| place.dims.contains_key(id)));
    if record.evidence.is_empty() {
        return None;
    }
    let listed = |place: &Place| -> BTreeSet<String> {
        let streams = place.streams.iter();
        streams
            .map(|(kind, name)| format!("{kind}/{name}"))
            .collect()
    };
    let mapping = groups
        .iter()
        .filter(|g| {
            let used = |(id, _): &(String, String)| *id == g.id;
            g.id == SERVICE_DIMENSION
                || record.evidence.iter().any(used)
                || places.iter().any(|p| p.dims.contains_key(&g.id))
        })
        .map(|g| (g.id.clone(), g.fields.clone()))
        .collect();
    // Which place lists which stream decides the answer; a digest keeps long listings small.
    let mut listing = Sha256::new();
    for place in places {
        listing.update(format!("{:?} {:?}\n", place.dims, listed(place)));
    }
    let key = (
        org.to_string(),
        record.cache_entries(),
        vec![service_key(service), format!("{:x}", listing.finalize())],
        vec![],
        Some(window),
        [mapping, vec![], vec![]],
        vec![],
    );
    let read = place_lookup(source, &record, service, places, window, groups);
    // A failed or partial search is not kept, so it never stands in for a later answer.
    held(cache, key, false, None, read).await
}

/// Reads each place through its best streams and answers the [`only_place`] they leave.
async fn place_lookup(
    source: &impl StreamSource,
    record: &Record,
    service: &str,
    places: &[Place],
    window: (i64, i64),
    groups: &[FieldAlias],
) -> anyhow::Result<(Option<Answer>, usize)> {
    let mut schemas: Vec<(TypedStream, Fields)> = Vec::new();
    for kind in [StreamType::Logs, StreamType::Traces, StreamType::Metrics] {
        let names: BTreeSet<&String> = places
            .iter()
            .flat_map(|place| &place.streams)
            .filter_map(|(k, name)| (*k == kind).then_some(name))
            .collect();
        let names: Vec<String> = names.into_iter().cloned().collect();
        let read = source.schemas(kind, &names).await?;
        schemas.extend(
            read.into_iter()
                .map(|(name, fields)| ((kind, name), fields)),
        );
    }
    let mut usable: Vec<PlaceStream> = schemas
        .iter()
        .filter_map(|(stream, fields)| PlaceStream::of(stream, fields, record, places, groups))
        .collect();
    // Only a stream several places report in can rule one out; after that, the larger the share of
    // a schema the record fills, the likelier one row holds it all.
    usable.sort_by(|a, b| {
        let reporting = |s: &PlaceStream| {
            let reports = |place: &&Place| place.streams.contains(s.stream);
            places.iter().filter(reports).count()
        };
        let share = |s: &PlaceStream| s.evidence.len() as f64 / s.fields.len() as f64;
        reporting(b)
            .cmp(&reporting(a))
            .then_with(|| share(b).total_cmp(&share(a)))
    });
    let Some(chosen) = chosen_streams(&usable, places) else {
        return Ok((None, 0));
    };
    let searches: Vec<_> = chosen
        .into_iter()
        .filter_map(|i| Some((&usable[i], usable[i].sql(places, service, groups)?)))
        .map(|(read, sql)| async move {
            let (kind, name) = read.stream;
            anyhow::Ok((read, source.search(*kind, name, sql, window).await?))
        })
        .collect();
    let count = searches.len();
    let pages = futures::future::try_join_all(searches).await?;
    // A full page may hide another place that also holds the values.
    anyhow::ensure!(
        pages.iter().all(|(_, hits)| hits.len() <= MAX_SERVICES),
        "a full page of places"
    );
    let mut seen: Vec<Seen> = record.evidence.iter().map(|_| Seen::default()).collect();
    let mut spelled: Vec<Answer> = vec![Answer::new(); places.len()];
    for (read, hit) in pages
        .iter()
        .flat_map(|(read, hits)| hits.iter().map(move |hit| (*read, hit)))
    {
        let (admitted, values) = places_of_hit(read, hit, places);
        let counts = |column: String| {
            let rows = hit.get(column).and_then(json::Value::as_f64);
            rows.is_some_and(|n| n > 0.0)
        };
        for (column, (dim, ..)) in read.evidence.iter().enumerate() {
            let seen = &mut seen[*dim];
            if counts(format!("d{column}")) {
                for place in &admitted {
                    let streams = seen.shown.entry(*place).or_default();
                    streams.insert(read.stream);
                }
            }
            // A stream naming no service may hold another one there; the registry tells them apart.
            if let [place] = admitted[..]
                && places[place].streams.contains(read.stream)
                && counts(format!("r{column}"))
            {
                seen.reported.insert((place, read.stream));
            }
        }
        // Groups arrive in any order, so of a place's spellings the first in sort order is kept.
        if let [place] = admitted[..] {
            for (id, value) in values {
                let kept = spelled[place].entry(id).or_insert_with(|| value.clone());
                *kept = kept.clone().min(value);
            }
        }
    }
    let answer = only_place(&seen, places.len()).map(|place| std::mem::take(&mut spelled[place]));
    Ok((answer, count))
}

/// The place every dimension shown in one place agrees on, when each other place reports other
/// values of one in a stream that showed it, and it does not lack more of the record's than those.
fn only_place(seen: &[Seen], places: usize) -> Option<usize> {
    let alone: Vec<_> = seen
        .iter()
        .filter(|seen| seen.shown.len() == 1)
        .flat_map(|seen| seen.shown.iter().map(move |(place, on)| (*place, on, seen)))
        .collect();
    let (found, ..) = *alone.first()?;
    let agree = alone.iter().all(|(place, ..)| *place == found);
    // Silence about a dimension proves nothing; only other values of it do.
    let ruled_out = |other: usize| {
        alone
            .iter()
            .any(|(_, on, seen)| on.iter().any(|s| seen.reported.contains(&(other, *s))))
    };
    // Its streams report the dimension there, yet never the record's value.
    let is_missing = |seen: &&Seen| {
        !seen.shown.contains_key(&found) && seen.reported.iter().any(|(place, _)| *place == found)
    };
    let missing = seen.iter().filter(is_missing).count();
    let others_out = (0..places).all(|place| place == found || ruled_out(place));
    (agree && others_out && missing <= alone.len()).then_some(found)
}

/// The best streams of each place, as indices into `usable`; `None` when a place has none, since
/// nothing could then rule it out.
fn chosen_streams(usable: &[PlaceStream], places: &[Place]) -> Option<BTreeSet<usize>> {
    let mut chosen = BTreeSet::new();
    for place in places {
        let mut alike: HashMap<Vec<usize>, usize> = HashMap::new();
        let before = |(_, stream): &(usize, &PlaceStream)| {
            let carried = stream.evidence.iter().map(|(dim, ..)| *dim).collect();
            let seen = alike.entry(carried).or_default();
            *seen += 1;
            *seen <= ALIKE_STREAMS
        };
        // Alike streams only wait their turn, so a place with few streams is read through them all.
        let (first, later): (Vec<_>, Vec<_>) = usable
            .iter()
            .enumerate()
            .filter(|(_, stream)| place.streams.contains(stream.stream))
            .partition(before);
        if first.is_empty() {
            return None;
        }
        let own = first.into_iter().chain(later).map(|(i, _)| i);
        chosen.extend(own.take(PLACE_STREAMS));
    }
    Some(chosen)
}

/// The places a row's location values admit, with those values as the row spells them.
fn places_of_hit(
    read: &PlaceStream,
    hit: &json::Value,
    places: &[Place],
) -> (Vec<usize>, Vec<(String, String)>) {
    let values: Vec<(String, String)> = read
        .ids
        .iter()
        .enumerate()
        .filter_map(|(i, id)| {
            let value = hit.get(format!("p{i}"))?.as_str()?;
            Some((id.to_string(), value.to_string()))
        })
        .collect();
    let admitted = places
        .iter()
        .enumerate()
        .filter(|(_, place)| values.iter().all(|(id, value)| place.admits(id, value)))
        .map(|(i, _)| i)
        .collect();
    (admitted, values)
}
