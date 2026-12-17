# IdP groups and claims

Neurouter reads groups and a few other claims from your identity provider, so that policies can name them.
Each organization sets its own mapping. Policies see the result as `principal.groups` and
`principal.claims.<name>`.

- **When:** claims are read at sign-in and kept until the user signs in again. A user's MCP tokens and API keys
  read them from that sign-in, and changes reach them within 30 seconds. Each sign-in replaces the previous one's
  claims. A one-time console link carries none, so it clears them. To bound how old they may get, set `maxAge`
  (see [Stale claims](#stale-claims-maxage)).
- **Which tokens:** only the verified ID token. Userinfo, tool arguments and request headers are never used.
- **Customers** (people who connect with an API's own sign-in) have no groups or claims.

## What each provider yields

| Sign-in | Groups by default | Notes |
|---|---|---|
| `OIDC_*` provider | the `OIDC_GROUPS_CLAIM` claim (default `groups`), as `oidc:<value>` | Your IdP must put the claim in the **ID token**. Okta: a groups claim on the ID token. Keycloak: the "Group Membership" mapper with "Add to ID token". Nested claims work as a dotted path (`realm_access.roles`). |
| Microsoft (Entra ID) | the `groups` claim, as `microsoft:<value>` | Set `groupMembershipClaims` in the app manifest (or add the "groups" optional claim). Entra sends group **object ids** (GUIDs) unless you choose names for synced groups: map the ids to names with `map`. Personal Microsoft accounts have no groups. |
| Google | none | Google ID tokens carry no groups. Google Workspace groups would need the Directory API, which isn't supported yet. The `hd` claim (hosted domain) can be exposed as an attribute. |
| GitHub | none | GitHub has no ID token. Organization teams through the GitHub API may come later. |
| External tokens (`auth.externalAs`) | none until you add an entry for the issuer | Read from the verified access token. |

### Entra ID: the groups overage

When a user is in more groups than fit in a token (200 in a JWT), Entra leaves the `groups` claim out and points
to Microsoft Graph instead (`_claim_names`, or `hasgroups` in implicit flows). Neurouter then marks the user's
groups as **unknown** (`groupsUnknown: true`), not as "no groups". A policy must not read an unknown set as empty.
To avoid the overage:

- emit **app roles** (`roles` claim) and set `claim: roles`, or
- choose "Groups assigned to the application" in the token configuration.

The same rule applies to any OIDC distributed claim.

## Issuer-qualified group names

Each issuer's groups carry a prefix: by default `oidc:`, `microsoft:` or the keyword of the issuer. The same raw
value from two issuers therefore never becomes one group. For example, `admins` from the `OIDC_*` provider is
`oidc:admins`, and `admins` from Entra is `microsoft:admins`.

- **One issuer:** set `prefix: ""` to use bare names. Only one issuer may do this. A bare-named issuer's values
  that start with another issuer's prefix are dropped, so they can't pose as that issuer's groups.
- **Explicit mixing:** to merge two issuers' groups into one Neurouter group, map both to the same name with
  `map`. Mapped names are used as written, without the prefix.
- **Validation:** prefixes must not overlap (`corp:` and `corp:eu:` are refused), and an issuer URL entry must
  set its prefix explicitly.

## Configuration

In `neurouter.yaml` (top level) or with `PUT /api/settings/identity` (admins only):

```yaml
identity:
  maxAge: 24h                           # optional: older sign-ins make groups and claims unknown
  issuers:
    - issuer: microsoft                 # oidc | google | github | microsoft | external | an exact issuer URL
      groups:
        claim: groups                   # default: groups (oidc: OIDC_GROUPS_CLAIM)
        prefix: "microsoft:"            # default: "<keyword>:"; required for an issuer URL; "" = bare names
        map:                            # claim value → Neurouter group (used as is)
          0b1f6c8e-3a0d-4a8e-9c55-2f1d9b7a1c11: finance
        unmapped: drop                  # keep (default, prefixed) | drop
      claims:                           # allow-list → principal.claims.<name>
        department: { claim: department }
        teams: { claim: teams, type: set }   # string (default) | set
    - issuer: https://login.example.com     # an exact issuer wins over its keyword
      groups: { claim: roles, prefix: "corp:" }
    - issuer: github
      groups: false
```

- `oidc` and `microsoft` are on by default. Listing either replaces its default, and `groups: false` turns it
  off.
- Only claims named here, plus the default groups claim, are stored at sign-in. A claim added later appears after
  the user's next sign-in.
- When `neurouter.yaml` sets `identity`, the API refuses changes with `409 config_managed`.

## Stale claims: `maxAge`

Claims are a snapshot of the last sign-in, and MCP tokens are refreshed without contacting the IdP. Without a
limit, someone removed from `finance` in the IdP stays in `finance` in Neurouter until they sign in again, which
could be weeks. If a policy lets `finance` approve refunds, that person keeps approving them for those weeks.

Set `maxAge` (minutes `m`, hours `h` or days `d`, from `5m` to `365d`; default: no limit). When the last sign-in
is older than that:

- the user's groups and claims become unknown: `groups: []`, `claims: {}`, `groupsUnknown: true`, so policies fail
  closed;
- the reason is given, e.g. `groups unknown: sign in again; last sign-in 31 days ago (maxAge 30d)`, in
  `principal.unknownReason` and `GET /api/me/identity`;
- the user signs in to the console again to refresh them. Their existing MCP tokens and API keys pick up the new
  claims within 30 seconds.

It applies to users (OAuth tokens and the console) and to API key owners. External tokens carry their own claims
on every request, and their lifetime is the token's.

## No sign-in recorded

Claims are stored at each sign-in. A user can have no stored sign-in at all: someone who has not signed in since
Neurouter started recording claims, or an account that was created but never signed in. Their groups are then
**unknown**, not empty:

- `groups: []`, `claims: {}`, `groupsUnknown: true`, with the reason
  `groups unknown: no IdP sign-in recorded; sign in to the console to record one`;
- this applies whenever the organization's mapping maps groups from some issuer, and the built-in `oidc` and
  `microsoft` entries do. Only an organization that turns groups off for every issuer (`groups: false`) reads "no
  sign-in" as "no groups", because no one can have any;
- API keys follow their owner: the owner's groups are unknown under `owner` until the owner signs in;
- signing in to the console once records the claims, and MCP tokens and API keys pick them up within 30 seconds.

Every sign-in stores a record, an empty one when the sign-in carries no claims. Users who sign in only with GitHub,
or only with a one-time local link, therefore have **known** empty groups, by design: their sign-in can't carry
any. A local link also replaces an earlier OIDC sign-in's groups (see [When](#idp-groups-and-claims) above), so a
"deny members of group X" rule does not apply to a user whose latest sign-in was a local link. Use `maxAge` to
bound how long any sign-in, local links included, counts.

Unknown groups only change decisions of policies that name a group. The call is decided with everything else about
the principal known (its type, role, email domain, claims), trying each way the principal could be in or out of the
groups the applicable policies name. If every way gives the same answer, that answer stands; if the answer depends on
the groups, the call is denied with the reason and a group policy is named. A policy that names no group decides as
if the groups were known, and a group policy for another action changes nothing. (With more than 5 named groups
applying to one call, the group policies are decided with the principal unknown instead, which may deny more.)

## Limits and validation

Claims are untrusted input, so each value goes through these checks:

- **Normalization:** NFC, then trimmed.
- **Refused values:** control characters, bidi overrides and zero-width characters, and values over 256
  characters. Values are never cut.
- **Groups:** a principal has at most 100. An invalid value, more than 1,000 raw values, or more than 100 groups
  after mapping make the set unknown. An incomplete set would let a "deny when in group X" rule miss.
- **Attributes:**
  - a value that doesn't fit its declared type is left out;
  - a `set` has at most 100 items;
  - each issuer exposes at most 32 attributes;
  - attributes live under `principal.claims`, so they can't shadow `scopes` or `role`.
- **Capture:** at most 64 claims per sign-in.

## Debugging

`GET /api/me/identity` shows, for the signed-in user in the active organization:

- the latest sign-in (provider, issuer, time);
- what was captured;
- which claims were unresolved;
- the resulting `groups`, `groupsUnknown`, `unknownReason` and `claims`.

`GET /api/settings/identity` (admins) shows the mapping as set and with the defaults applied.

## API keys

An API key has no groups or claims of its own. Its owner's groups and claims, from the owner's latest sign-in,
are available as `owner`, so a policy can test whether the key's owner is in a group.

## In the audit log

Audit rows don't keep groups or claims unless an admin chooses some, per organization:

```http
PATCH /api/settings
{ "audit": { "principalAttrs": { "groups": true, "claims": ["department"] } } }
```

Tool calls then carry a `principal_attrs` snapshot: the chosen claims the caller has, their groups if chosen, and
what was chosen (`captured`), so a later reader can tell "no such claim" from "not recorded". An API key's row
holds its owner's attributes; customers' rows hold none. The snapshot goes through the same redaction as
arguments, is part of the row's hash chain, and is in exports. Rows written before the setting (or with it off)
have no snapshot. At most 50 claims and 100 groups are kept.
