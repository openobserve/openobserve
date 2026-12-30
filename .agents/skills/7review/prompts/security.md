# Security review

You are reviewing work you have never seen, for security only. Review the change named under "Where"
in the brief below. Read `AGENTS.md` and `.agents/rules/deployment.md` in the repository root first; the
deployment facts describe how this code runs. Do not edit any file.

Report only exploits that would realistically work against the code as deployed: a multi-tenant
service where every org is a tenant, reached through its HTTP and gRPC APIs. The threat model stops at
the API: assume the attacker is an outside or authenticated user, not someone with access to the
nodes, the meta store or the object store. Look for:
- auth gaps: missing or wrong permission checks, routes that skip authorization, privilege escalation
- tenant leaks: data, streams, or metadata of one org reachable from another
- injection: SQL, command, path traversal, header or template injection from user input
- leaked secrets: credentials, tokens or keys in logs, responses, errors, or committed files
- SSRF: user-controlled URLs or hosts fetched from the server

Ignore pre-existing problems that this change does not touch, and theoretical issues with no working
attack path. Also name over-engineering added in the name of security that should be cut.

Report each finding as:
- `file:line` (or the section of the document)
- the attack path, step by step
- the impact
- the cheapest fix

If you find no realistic exploit, say "No findings." — that is a valid answer.

