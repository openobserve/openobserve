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

//! A fixed RS256 keypair for tests that need Dex-shaped tokens; never built into a release.

use jsonwebtoken::{EncodingKey, Header, encode};

const PRIVATE_KEY_PEM: &str = "-----BEGIN PRIVATE KEY-----
MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQDGTBNl8SrAdlAU
fsXuDA7mAVAOd9et3zx5zxaPCxGbHCUyMfBxPTUiBgJVfZw82PEGZW/nIBg0Jh9y
oVxfPZI8IjBTWyhv+pjewe2a8sIquEeeK1ke6INUhTP98P2xeabw+LeTtuBOVVxy
84+wIrSOMpytyiW+PPRpfUZ6odTBnV1lPVesI/z3eodmVBrGApEK1mRo+zCRboh7
N6ZgWJLNcp94ChHN0EkKktyBLaFQFd/6n3ZZGO9BrlaUNTIMa2cw4W6TZgQ44Pg2
XEudkr9nIPIQSkiW1BapnB2bWufFO7Qa5XQv1i1jA7FjOMiFLM04hJtVNKsEqdTD
zNTAvgIVAgMBAAECggEAevmE8iyM6cy1vvAbyZP6zVM1FbPmsrKFq7js8YrYwUvE
GYv05BUkVVRKsD/025tiZigULM6vk++sgwdk5L+nZ9mABMG8oy1TDppPw08XcSzV
ZVbWrx9dCtaMtsh0XFLoX/quxlGca5fufG9lxcLQHHtwxSpfG8prfNwvEDA6ZFMe
Rsovk/4UCLWDSA6TDzjl/rgMiiqHPUe2bZn4Dmz6dB75JGqDUlRrHzYf0EpbirXN
sHqVmCTN5coQ9YEbVxO5YvvCA2VIzaOV/vtjsxVo6AW0Su6Q1zG95e6B+dHT8gq3
23zdDDyhvuLZZDuJxMjTzYrdKa6Cbj5cxRMARY1HhQKBgQDugLVcmrmD+a+CyROb
QLJkFpLks6u9mIR88i1GofCdswcic77DFm9dJ08Qf38+liWL8hCr1WJdJgPLXxNp
h3gseKn6RL1p2dwFAkSRMO88vxVc4PYMFds7PfJC/tuN2Sc1/03o05mwBkeEX9On
dhhFqJWcCRmPI9nf4L5OL98LfwKBgQDU2EVZqvTTDvqXr7oh7DJ7YD/GUNuEop2K
1L4fnrq+HVCKZ8wzTh8yjKfO6fpZf4wWZGETBWbg87nexpap8BDzQxwBIJzmEE7H
qbgoyb1kWbXN7r4Zz9KMK/lrmaH9Uzr/W1ZJNdDhyuJBna7s3Y5BZFEdXTPoB0ez
tgdHqCXMawKBgQCF9n9oC3RGX9moYV8E5jsNIuzRTuYZMXDBaZnqwY0QVv2b6V1t
4M0eirTLNIH5Woaua4HXspx0a6TX94hEzxW+DOyUqUWnDfqaSaLP1qeZ/E54g9dQ
BHrGdM39uX8C1sVCfCt7qlb52x0Simys9BVAEygto6Lalq2LJYZfDl5+6wKBgFao
k1vVwgZos9isgHEtVMRsxKp+41GWT+Rlh98h5lBfaRpg9n/xD7yqDeyt0PM9fhDj
36455dAzC3tLia45Av24Vh+TYq4894ZNcKCSutyvtdjZmmax+bx+bvfDPnQAviWX
z4LROXGlBAfJJp5j+nZfXLNC7k5LIINn2oDvUixvAoGBAMhtnO1d8ufI9swV2i3T
f65K5EUUYygLm1AXgFCenb6L9golR0XCtibdEI8lCBK7mGjrLAbV0z9gNVoc7uZ7
plzPFc/u57aR2ej7TOIVdtH4o5dfd55UJFwocNvfSBAAoGHaUlQ19/JZpu1g+LVk
CN5lTowpVXP2OIiiNTGa75Fj
-----END PRIVATE KEY-----";

/// The JWKS holding the public half of the test key, under kid `test-key`.
pub fn jwks() -> String {
    r#"{"keys":[{"kty":"RSA","kid":"test-key","alg":"RS256","use":"sig","n":"xkwTZfEqwHZQFH7F7gwO5gFQDnfXrd88ec8WjwsRmxwlMjHwcT01IgYCVX2cPNjxBmVv5yAYNCYfcqFcXz2SPCIwU1sob_qY3sHtmvLCKrhHnitZHuiDVIUz_fD9sXmm8Pi3k7bgTlVccvOPsCK0jjKcrcolvjz0aX1GeqHUwZ1dZT1XrCP893qHZlQaxgKRCtZkaPswkW6IezemYFiSzXKfeAoRzdBJCpLcgS2hUBXf-p92WRjvQa5WlDUyDGtnMOFuk2YEOOD4NlxLnZK_ZyDyEEpIltQWqZwdm1rnxTu0GuV0L9YtYwOxYzjIhSzNOISbVTSrBKnUw8zUwL4CFQ","e":"AQAB"}]}"#.to_string()
}

/// Signs `claims` with the test key.
pub fn mint(claims: &serde_json::Value) -> String {
    let mut header = Header::new(jsonwebtoken::Algorithm::RS256);
    header.kid = Some("test-key".to_string());
    let key = EncodingKey::from_rsa_pem(PRIVATE_KEY_PEM.as_bytes()).expect("valid test RSA key");
    encode(&header, claims, &key).expect("token encodes")
}
