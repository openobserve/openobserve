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

//! These models define the schemas of HTTP request and response JSON bodies in
//! billings API endpoints.

use o2_enterprise::enterprise::cloud::billings as cloud_billings;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

#[derive(Debug, Deserialize)]
pub struct CheckoutSessionDetailRequestQuery {
    pub session_id: String,
    pub status: String,
    pub plan: String,
}

#[derive(Clone, Debug, Serialize, ToSchema)]
pub struct ListInvoicesResponseBody {
    #[schema(value_type = Vec<utoipa::openapi::Object>)]
    pub invoices: Vec<cloud_billings::StripeInvoice>,
}

#[derive(Clone, Debug, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub struct ListSubscriptionResponseBody {
    pub subscription_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub customer_id: Option<String>,
    /// Billing provider: "stripe", "aws", or "azure". Omitted for external-contract subs.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
}

impl From<cloud_billings::CustomerBilling> for ListSubscriptionResponseBody {
    fn from(value: cloud_billings::CustomerBilling) -> Self {
        let provider = match value.provider {
            cloud_billings::MeteringProvider::NoOp => None,
            other => Some(other.to_string()),
        };
        Self {
            subscription_type: value.subscription_type.to_string(),
            customer_id: value.customer_id,
            provider,
        }
    }
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct NewUserAttribution {
    pub from: String,
    pub company: String,
    /// Data source picked in the Get started dialog, absent when none was picked.
    #[serde(default)]
    pub first_source: Option<String>,
    #[serde(default)]
    pub skipped: bool,
}

#[cfg(test)]
mod tests {
    use cloud_billings::{CustomerBilling, MeteringProvider, SubscriptionType};

    use super::*;

    fn billing_with_provider(provider: MeteringProvider) -> CustomerBilling {
        let mut cb = CustomerBilling::new("admin@example.com", "org-x");
        cb.provider = provider;
        cb.subscription_type = SubscriptionType::Rate;
        cb.customer_id = Some("cus_abc".to_string());
        cb
    }

    #[test]
    fn test_list_subscription_response_omits_provider_for_noop() {
        // External-contract orgs (NoOp provider) must hide the provider field
        // from the API response — that's the contract the frontend relies on
        // to detect "this is an external contract" vs. a real billing backend.
        let mut cb = billing_with_provider(MeteringProvider::NoOp);
        cb.subscription_type = SubscriptionType::ExternalContract;
        cb.customer_id = Some("custom".to_string());

        let body: ListSubscriptionResponseBody = cb.into();

        assert!(body.provider.is_none());
        assert_eq!(body.subscription_type, "external-contract");
        assert_eq!(body.customer_id.as_deref(), Some("custom"));

        let json = serde_json::to_value(&body).unwrap();
        assert!(
            json.get("provider").is_none(),
            "provider field must be omitted from JSON for NoOp, got {json}"
        );
    }

    #[test]
    fn test_list_subscription_response_includes_provider_for_stripe() {
        let body: ListSubscriptionResponseBody =
            billing_with_provider(MeteringProvider::Stripe).into();

        assert_eq!(body.provider.as_deref(), Some("stripe"));
        assert_eq!(body.subscription_type, "pay-as-you-go");
    }

    #[test]
    fn test_list_subscription_response_includes_provider_for_aws_and_azure() {
        let aws: ListSubscriptionResponseBody = billing_with_provider(MeteringProvider::Aws).into();
        assert_eq!(aws.provider.as_deref(), Some("aws"));

        let azure: ListSubscriptionResponseBody =
            billing_with_provider(MeteringProvider::Azure).into();
        assert_eq!(azure.provider.as_deref(), Some("azure"));
    }
}
