# The error contract

What a refusal answers. The cases are `vectors.json`, and § 1 and § 2 state the
rules they pin. The envelope an error travels beside is
[envelope](../envelope/README.md).

## Who conforms

A **host** answers a refusal by every rule here. A **client** acts on `status`,
`kind`, `retryable`, `errors` and `data`; `detail` is a sentence for a person,
in the host's own words.

## 1. The body

```json
{
  "type": "about:blank",
  "title": "Conflict",
  "status": 409,
  "detail": "Post: slug \"p1\" is already taken.",
  "kind": "duplicate",
  "retryable": false,
  "instance": "fa1cf2de1d4c46edbba15150149fbba6",
  "errors": [{ "pointer": "/slug", "detail": "is already taken" }]
}
```

- r[errors.body.members] **The body is RFC 9457's, as
  `application/problem+json`** (`FJS-D2536`). Six members are always present:
  `type`, `title`, `status`, `detail`, `kind` and `retryable`. `title` is RFC
  9110's phrase for the status, or `Client Error` or `Server Error` for a
  status that has none; `detail` is the sentence for this occurrence, and
  `type` is `about:blank` until a host defines a type of its own.
- r[errors.body.instance] **`instance` is the request's correlation id**,
  present wherever the request was given one. A refusal before a request has an
  id carries none.
- r[errors.body.oneSerializer] **One place turns a thrown value into this
  body.** A raw route, a refused row of a write of many and a socket frame all
  answer it.
- r[errors.body.retryable] **`retryable` says whether the same request could
  succeed.** It is the kind's own answer unless the thrower said otherwise of
  this request, and a request whose outcome is unknown is never retryable.
- r[errors.list.entries] **`errors` is one list for everything wrong with the
  request** (`FJS-D2534`, `FJS-D2537`): `{ pointer, detail }` for the body, a
  pointer being RFC 6901 and the empty pointer the whole payload, and
  `{ parameter, detail }` for the query, a refused directive included.
- r[errors.list.beside] A count refused adds `value` and `max` beside the list,
  and an unknown `$` name adds `available`.
- r[errors.list.inProcess] In process an entry is `{ path, message }` or
  `{ parameter, message }`.
- r[errors.body.data] **`data` is the payload the thrown class declared,
  whole** (`FJS-D2538`), and absent when it declared none.
- r[errors.many.refusedRow] **A refused row of a write of many is
  `{ data, error }`**, `error` being this body without `instance`.
- r[errors.many.noneWritten] None written is a 422 whose `data.errors` holds
  the rows (`FJS-D2535`).
- r[errors.headers] **A 401 carries `WWW-Authenticate`, a 405 `Allow`, a
  limiter's refusal `Retry-After`.**
- r[errors.body.silentCause] **A 500 outside development says nothing of its
  cause.**
- r[errors.status.source] **A thrown failure's status is the `status` or
  `statusCode` it carries, from 400 to 599.** A failure named for one of the
  host's refusals takes that refusal's status. Any other failure is a 500, and
  so is a thrown value that is no failure: a string, a bare object, nothing.
- r[errors.status.notCode] **A numeric `code` on a thrown value is not a
  status.**

## 2. The fault kinds

r[errors.kind.closedSet]
**`kind` is one of twenty-three fault kinds** (`FJS-D2540`), and the `faults`
cases hold three answers about each: whether the same request could succeed,
whether it says the other side is unwell, and who acts.

r[errors.kind.named]
The thrower names the kind. Where it names none the status answers, by the
Status column below: a 409 answers `contended` when retryable and `refused`
otherwise, a 502 answers `server_error`, any other 4xx `invalid_request` and
any other 5xx `internal`.

r[errors.kind.ownAnswer]
Twelve kinds are an answer a host gives a caller:

| Kind | Says | Status | Retryable | Who acts |
| --- | --- | --- | --- | --- |
| `invalid_request` | the request is wrong as written | 400, 422 | no | the caller fixes it |
| `unauthenticated` | no credential that works | 401 | no | the user signs in |
| `forbidden` | this caller may not | 403 | no | the user asks for access |
| `not_found` | nothing here for this caller | 404, 410 | no | the caller |
| `contended` | another writer got there first | 409 | yes | the caller reads again and re-applies |
| `duplicate` | a value that must be unique is taken | 409 | no | the user picks another |
| `refused` | well formed, and a rule or the row's state forbids it | 402, 409 | no | the user changes the state first |
| `rate_limited` | asked too fast | 429 | after the wait | the caller waits |
| `timeout` | ran out of time | 408, 504 | yes | the caller, then the operator |
| `unavailable` | cannot serve now | 503 | yes | the caller waits |
| `not_implemented` | no such function here | 405, 501 | no | the caller |
| `internal` | a defect of this app | 500 | no | the operator, by `instance` |

r[errors.kind.foreignCall]
Eleven are a call the host made to another system, and a fault of such a call
keeps its own word, so an outage elsewhere reads apart from a defect here:

| Kind | Says | Retryable | Who acts |
| --- | --- | --- | --- |
| `target_not_found` | the host holds no target by that name | no | the operator |
| `connection_failed` | no connection was made, or it was lost | yes | the operator |
| `auth_failed` | the credential did not work at the target | no | the operator |
| `server_error` | the target answered 5xx, other than 501 and 505 | yes | the operator |
| `stream_error` | a stream died, or ended inside an event | no | the operator |
| `client_error` | the target refused the request with a 4xx | no | the caller |
| `invalid_response` | the answer is unusable: not the payload expected, or one that did not parse or validate | no | the operator |
| `circuit_open` | not sent: this target's breaker is open | yes | the caller |
| `overloaded` | not sent: too much is already in flight | yes | the caller |
| `redirected` | the target answered a redirect, which is not followed | no | the operator |
| `aborted` | the caller left before an answer came | yes | the caller |

r[errors.kind.unwell]
Five kinds say the other side is unwell, which is what a circuit breaker
counts: `timeout`, `unavailable`, `internal`, `connection_failed` and
`server_error`. A 4xx from a target is the target answering, and counts for
nothing.

## 3. The vectors

`vectors.json` states its own case count and names its fields. Its groups are
pointers, what a status says when the thrower names no kind, the fault kinds,
what a thrown value becomes, what may be said outside development, and requests
asked of a real app over HTTP and as a socket frame. A write of many is in
`../envelope/vectors.json`, which carries the dataset it needs.

## 4. A second implementation

**The `pointers`, `kinds`, `faults` and `requests` groups need no type of the
host's.** `thrown` describes a failure by its properties, so a host in another
language raises its own value carrying them.
