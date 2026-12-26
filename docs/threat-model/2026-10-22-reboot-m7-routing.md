# Reboot M7: model routing, fallback and usage

## What changed

- Auto sorts each request into a task kind (quick, reasoning, coding,
  vision, long context) and tries models in an order for that kind; the
  owner can pin a model per kind in Settings.
- When a route fails with a rate limit, an outage or a network error before
  anything reached the person, the loop records `round.dispatch_failed` and
  sends the round to the next eligible route (at most twice).
- OpenRouter's catalogue refreshes in the background; requests never start a
  refresh.
- Each request's model, tokens and estimated cost are kept and shown under
  the answer and per day in Settings.

## Threats and controls

| Threat                                                                               | Control                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Text in a prompt or a retrieved page talks Auto into a pricier or less private model | The task kind comes only from the person's own prompt and the request's requirements, never from retrieved content. Ordering only ranks routes; every candidate still passes the classification, residency and capability checks, so a higher rank can never make an ineligible route eligible. The per-request cost cap still applies. |
| A fallback hides which model produced an answer                                      | The ledger records the failed dispatch and the new route; the stream announces the model that answers, and the answer shows it. Fallback happens only before any text reached the person, so no answer mixes two models.                                                                                                                |
| Fallback sends data to a route it should not reach                                   | The fallback route is chosen by the same resolver with the same data classification; failed routes are excluded, nothing is relaxed. A non-retryable error (for example a refusal) is not retried elsewhere.                                                                                                                            |
| Expired catalogue metadata makes a model look capable                                | Capability checks still use only a fresh catalogue; the change only moves the refresh off the request path. A request waits at most 3 seconds for a refresh already under way.                                                                                                                                                          |
| The usage log grows without bound                                                    | It keeps the last 1,000 requests and 400 days, in a settings table that keeps only its latest row.                                                                                                                                                                                                                                      |
| Local discovery stalls routing                                                       | Ollama discovery is cached for a minute and limited to 1.5 seconds.                                                                                                                                                                                                                                                                     |
