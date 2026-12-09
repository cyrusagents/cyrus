# Cyrus for Mac distribution (prepared, not live)

```bash
# 1. Build one installer per architecture from pinned, verified inputs (inputs.lock.json)
distribution/package-release.sh --arch apple-silicon --channel staging --version 0.1.0-staging.1
distribution/package-release.sh --arch intel         --channel staging --version 0.1.0-staging.1
#    production refuses without CYRUS_DEVELOPER_ID + CYRUS_NOTARY_PROFILE

# 2. Verify an installer against its manifest (read-only)
distribution/verify-artifact.sh build/release/<v>/<arch>/<file>.dmg build/release/<v>/<arch>/manifest.json

# 3. Approve it for a download URL (the only writer of worker/channels.json)
bun distribution/promote.ts --channel staging --arch intel --tag mac-v0.1.0-staging.1           # from the GitHub release
bun distribution/promote.ts --channel staging --arch intel --tag mac-v0.1.0-staging.1 --local <dir> --channels /tmp/c.json  # dry run

# 4. Redirect Worker (downloads.atcyrus.com): cd worker && bun test && wrangler deploy
```

- **Tags:** releases are `mac-v<semver>`. They are never marked as the repository's "latest", which the CLI owns.
- **Staging** builds are `-staging.N` prereleases, with bundle ID `com.atcyrus.device.staging`. They are reachable only through explicit-version URLs under `/staging/mac/<version>/<arch>`.
- **Production** has the stable URLs `/mac/apple-silicon` and `/mac/intel`. They return 404 "not available yet" until a Developer ID signed, notarized release passes `promote.ts`.

Nothing here is deployed. See ../PRODUCTION_PLAN.md §5 and §7 for the required Cloudflare, GitHub and Apple changes.
