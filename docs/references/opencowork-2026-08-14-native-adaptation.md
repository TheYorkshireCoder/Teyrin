# OpenCowork 2026-08-14 native adaptation review

## Source reviewed

The public `OpenCoworkAI/open-cowork` repository was reviewed at MIT-licensed
commit `ec5bd270861fd4531bda44554766b8b5bd009242`. This is a research record,
not a vendored component. Teyrin imports no source, package, asset, branding or
runtime behaviour from OpenCowork.

The nested OpenCowork `.claude/skills/{docx,pptx,xlsx,pdf}` material remains
out of scope: it has a separate Anthropic licence that prohibits copying,
derivatives and redistribution. It is not a reference for product code,
recipes, templates or documentation.

## Useful mechanics to reproduce natively

| Observed mechanic                                               | Teyrin-native adaptation                                                                                      | Security boundary                                                                   |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Curated provider setup guidance and common endpoint recognition | Versioned repository-owned provider guidance catalogue for safe model-screen help and setup detection         | Guidance cannot add an endpoint, model, credential, capability or egress permission |
| Provider/model presets                                          | Immutable Teyrin approved profile summaries with compatibility metadata                                       | Electron main remains the only resolver and credential holder                       |
| Capability-oriented product navigation                          | Safe capability catalogue projected from existing control-plane grants, artifact recipes and connector states | A visual card never grants capability or loads third-party code                     |
| Simple installed/available connection presentation              | Connector store UI driven only by registered Teyrin connector descriptors                                     | No plugin marketplace, remote loader or unreviewed connector installation           |

## Explicitly rejected mechanics

- A dynamic plug-in or skills loader that can install, execute or discover
  arbitrary local/remote code.
- A broad tool executor with filesystem, spawn, browser or generic network
  authority.
- Provider defaults supplied by a renderer, configuration file or remote
  registry at runtime.
- Any user interface claim that an unavailable capability is installed.

## Licence and replacement boundary

No dependency is added. Any later substantial source adaptation requires a
path-and-commit record in `THIRD_PARTY_NOTICES.md`, retention of the MIT notice,
independent Teyrin tests, and a same-change licence-ledger update. The native
catalogue remains replaceable repository TypeScript over Teyrin contracts.
