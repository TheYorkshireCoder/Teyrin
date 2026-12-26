# ADR-0017: Bound SharePoint URL resolution and native read consent

- Status: accepted
- Date: 2026-08-13
- Owners: Teyrin maintainers
- Related work: Epic 9 family closure
- Security review: completed (Sol-required)

## Context

Keyword SharePoint discovery can lag Microsoft indexing and is not the product
goal by itself. The goal is safe, explicit selection of an intended site and
drive followed by permission-aware cited retrieval. A compromised renderer
must also not be ambient authority to read selected Microsoft evidence.

## Decision

Keyword discovery remains optional. The connector also accepts an exact HTTPS
SharePoint site URL, canonicalises its tenant hostname and supported site path,
then resolves it through Microsoft Graph's site-by-hostname/path operation.
It rejects credentials, query strings, fragments, non-SharePoint hosts,
suffix-spoofing, traversal and encoded separator attacks. Graph credentials
remain in the broker; a returned site must retain the same canonical tenant
host, and drives still require explicit selection in the authenticated scope.

The product acceptance property is explicit selection plus permission-aware
cited evidence, not a guarantee that Microsoft's keyword index returns every
site. Evidence search, evidence synchronisation and founder work that may read
Microsoft content require a native main-process confirmation. Renderer IPC
cannot supply or bypass that confirmation.

## Consequences

Microsoft search-index lag is recorded as an external provider limitation, not
reported as a passed keyword-search test. Live acceptance may use the exact
path only when direct evidence proves that the same selected site/drive is
searchable and cited. Cancellation remains a no-op with no Microsoft read.
