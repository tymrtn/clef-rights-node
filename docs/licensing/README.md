# Software licensing

## Current release

The source is free. Anyone can build, self-host and integrate Clef Rights Node directly under the license for their version. [AGPL-3.0-only](../../LICENSE) applies to `main` and the latest release, `v0.2.1`, as it did to `v0.2.0` and `v0.1.0-alpha.1`. Clef is reconsidering the license for future releases. No replacement has been chosen.

Clef requires no per-organization software license purchase, partner enrollment or service fee to self-host or integrate directly. Operators cover their own infrastructure and follow the [source disclosure requirements](../SELF_HOSTING.md#required-production-configuration). `GET /v1/node/info` identifies the software license, source URL and revision.

## What the released API does

A label controls its catalog, which fields it publishes and the rules for using its recordings. Requesters use one common interface across participating labels, rather than a custom connector per label. Each source node checks its own authority records and policy. Reading published terms gives no permission to use the music.

- **Read:** Anyone can read a published entry's terms without an account.
- **Search:** Federation is off by default. Once enabled, a signed-in user or an integration with `directory:read` can search the local node and up to eight configured peers. The searching node pins each peer's key.
- **Request:** An authorized user or an integration with `permissions:request` submits a request through its own node. For cross-node requests, the source must also pin the requesting node's key. The source returns a signed status. Grants and lifecycle changes carry receipts; a rejection is a status, not a grant receipt.

The [federation proof](../foundation/CATALOG_FEDERATION.md#hosted-proof) used fictional catalogs on two Clef-operated reference nodes. The release has no automatic peer discovery, global index, cross-node negotiation or payment.

## Proposed services

Clef proposes to earn revenue only from two optional services:

- **Implementation:** helping an organization set up its node and connect its systems.
- **Managed federated API access:** operating connections to participating nodes on a requester's behalf.

Service fees would fund software updates and maintenance. Neither service is a paid offering in this release. Using the common API directly does not depend on either service.

## Historical drafts: superseded partner plan

The September 2026 plan proposed separate installation and support permissions and an annual fee per client organization. That plan is superseded. Its prices, enrollment process, proposed restrictions and adoption steps are historical, not current requirements or a decision about a future license.

- [Clef Own-Node License draft](CLEF_OWN_NODE_LICENSE_DRAFT.md) (not adopted)
- [Partner term sheet draft](CLEF_PARTNER_TERM_SHEET_DRAFT.md) (superseded commercial terms)
- [Partner business case and workflow draft](PARTNER_BUSINESS_CASE_AND_WORKFLOW_DRAFT.md) (superseded assumptions and operating model)
- [Original overview, examples and adoption checklist](https://github.com/tymrtn/clef-rights-node/blob/ab84a39e43332d6af3fcc9239df246e4c051cc66/docs/licensing/README.md) (archived for context)

## Third-party components

Preserve third-party notices. A preliminary local metadata inspection on September 5, 2026 found MIT, ISC, Apache-2.0, CC-BY-4.0, BlueOak-1.0.0, MPL-2.0, BSD-3-Clause, and 0BSD declarations in the frontend lockfile, and LGPL-with-exceptions metadata for installed `psycopg2-binary`. This is a starting inventory, not a complete source, container, binary, or transitive-dependency audit; component obligations remain independently applicable.
