# gcp-spend-protection-node

The enforcement provider contract (`GcpSpendEnforcementProvider`) and its extension point
(`gcpSpendEnforcementExtensionPoint`). Adopters: `HOW_TO_INTEGRATE.md` > Hard caps.

## What a provider promises

1. `capId` is the idempotency key: `enforceCap` acts once per `capId`, however often it is asked.
2. Once `liftCap` was called for a `capId`, an `enforceCap` of that `capId`, late or still running, stops nothing.
3. `liftCap` is safe to repeat, is also asked for a cap that stopped nothing, and answers `lifted` only once the
   project runs again.
4. A call has a deadline of 90 seconds, signalled by the `signal` of its context: past it, stop.

## The states of a cap record

One record per crossing (`spend_caps`). The plugin serialises everything that happens to one project's records
(advisory lock), across replicas.

| State | Meaning | In force |
|---|---|---|
| `applying` | written before the call; left so by a replica that stopped | yes |
| `enforced` | the provider said it stopped the project | yes |
| `unknown` | no answer, or one that does not say that nothing was done | yes |
| `failed` | the provider said that it did nothing | no |
| `dry_run` | shadow mode, or a provider that stops nothing | no |
| `lifted` | a lift was confirmed, or the cap released | no |

A record also carries **lift requested** (set before a provider is asked to lift, never cleared) and **unanswered**
(a call ended without an answer, so it may still be running).

| From | Event | To |
|---|---|---|
| none | crossing, active | `applying`, then by the answer |
| none | crossing, shadow | `dry_run` |
| `applying`, `unknown`, `failed`, `dry_run` | the same crossing again, due, **no lift requested** | `applying`, same `capId` |
| `applying` | `enforced` / `dry_run` answered | `enforced` / `dry_run` |
| `applying` | refusal that says nothing was done, first call | `failed` |
| `applying` | any other answer, an error, the deadline | `unknown` |
| `applying`, `unknown`, `failed`, `lifted`, `dry_run` | `enforced` answered after the deadline | `enforced` |
| any state a provider was asked in | lift or release asked | same state, lift requested |
| the same | lift confirmed, or release | `lifted` |
| the same | lift refused, failed or unanswered | same state; no `enforce` is sent again |

A lift targets the record in force; with none, the records left unanswered and the latest one a provider was asked
about. `NOT_CAPPED` is answered only for a project no provider was ever asked to cap. A lift holds the month of the
cap and the month it was made in, until the cap amount is raised above what it was at the lift.

## Events at once on one project

| Under way | Then | What happens |
|---|---|---|
| job (calling) | job, another replica | skips the project |
| job (calling) | lift, release | `409 CAP_BUSY` |
| lift, release | job | skips the project; the next run sees the result |
| lift, release | lift, release | `409 CAP_BUSY` |
| job (calling) | policy save | saved; the call under way keeps its figures, the next run reads the new policy |
| lift | late `enforced` answer | recorded after the lift: the project reads as capped, lift again |
