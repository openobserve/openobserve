# UI search requests

- New UI features fetch search results over the HTTP streaming endpoints, not
  the one-shot ones. Logs and other SQL searches use
  `POST /api/{org}/_search_stream`, or `_search_multi_stream` for several
  streams. Traces use `GET /api/{org}/{stream}/traces/latest_stream`. Call them
  through `useHttpStreaming` in `web/src/composables/useStreamingSearch.ts`,
  which handles chunking, cancellation and the `trace_id`. Do not add new UI
  callers of `_search`, `_search_multi` or `traces/latest`. Wherever a
  streaming endpoint is supported for a call, the UI uses it, in existing code
  as well as new code. The one-shot endpoints are for the public API and for
  the few UI calls that have no streaming equivalent yet.
