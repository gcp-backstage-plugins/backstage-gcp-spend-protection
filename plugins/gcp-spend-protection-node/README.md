# gcp-spend-protection-node

The enforcement provider contract (`GcpSpendEnforcementProvider`) and its extension point
(`gcpSpendEnforcementExtensionPoint`). Adopters: `HOW_TO_INTEGRATE.md` > Hard caps.

The built-in `gcp-native-spend-cap` is the exception to what follows: Google enforces its spend cap budgets by itself,
so the plugin arms them ahead of the crossing and records a cap when Google says it paused a service
(`enforceCap` is never called). Its lift follows the rules below.

## What a provider promises

1. `capId` is the idempotency key: `enforceCap` acts once per `capId`, however often it is asked.
2. Once `liftCap` was called for a `capId`, an `enforceCap` of that `capId`, late or still running, stops nothing.
3. `liftCap` is safe to repeat, is also asked for a cap that stopped nothing, and answers `lifted` only once the
   project runs again.
4. A call has a deadline of 90 seconds, signalled by the `signal` of its context: past it, stop. `askedByPerson` in
   the context of `liftCap` says that a person asks now: try at once what would be tried later.
5. A lift not finished but with nothing to count as an attempt (under way, waiting for capacity or for a person) answers
   `failed` with `retryAfterSeconds`: the plugin asks again then, as long as it takes. `report` says to FinOps what the
   lift did or what a person has to do; it is mailed when it changes.
6. A stop under way answers `failed` with `pending`: no attempt is counted.
7. `followCap`, if given, is called every minute for a cap in force: keep what can only be read for a short while.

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
| `applying` | `enforced` answered | `enforced` |
| `applying` | `dry_run` answered, first call | `dry_run` |
| `applying` | refusal that says nothing was done, first call | `failed` |
| `applying` | any other answer, an error, the deadline | `unknown` |
| `applying`, `unknown`, `failed`, `lifted`, `dry_run` | `enforced` answered after the deadline | `enforced` |
| in force | lift or release asked | same state, lift requested: **lift not confirmed** |
| lift requested, in force | lift confirmed, or release | `lifted` |
| lift requested, in force | refused, failed, unanswered, provider gone | unchanged; asked again by the job, 5 times |
| not in force | lift asked again, confirmed or not | unchanged: no hold appears |

A record whose lift was requested is never sent an `enforce` again: a later crossing gets a new record and a new
`capId`. While it is in force it holds back any new cap, and the job says so.

A lift targets the record in force, or with none the latest one a provider was asked about, and every record left
unanswered. `NOT_CAPPED` is answered only for a project no provider was ever asked to cap. A lift of a cap in force
holds the billing month (from midnight US Pacific time) of the cap and the one it was made in, until the cap amount is raised above what it was at the lift.

## Events at once on one project

| Under way | Then | What happens |
|---|---|---|
| job (calling) | job, another replica | skips the project |
| job (calling) | lift, release | `409 CAP_BUSY` |
| lift, release | job | skips the project; the next run sees the result |
| lift, release | lift, release | `409 CAP_BUSY` |
| job (calling) | policy save | saved; the call under way keeps its figures, the next run reads the new policy |
| lift | late `enforced` answer | recorded after the lift: `lift not confirmed`, and the job lifts again |
