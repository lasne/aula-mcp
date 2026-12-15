## Summary

`Casperjuel/aula-mcp` `main` (`__SHA__`) does not merge cleanly into this fork, and the conflict is outside the files `apply-fork.ts` can rebuild. This branch is upstream `main`. GitHub will report the conflicts. Do not merge it while they remain, and do not take upstream's add-on name, slug, or token path when resolving `homeassistant-addon/config.yaml`.

The sync already takes upstream and reapplies the overlay for `config.yaml`, `run.sh`, the Dockerfile, `build.yaml`, `repository.yaml`, `README.md`, and `docs/home-assistant.md`. A conflict listed below is a file that overlay does not own.

After the conflicts are resolved:

- keep `name: aula-mcp (lasne)`, `slug: aula_mcp_lasne`, and the `lasne/aula-mcp` clone URL
- keep the MitID session on `/data/aula-mcp`
- keep `AULA_MCP_WRITE` and `AULA_MCP_RAW` unset. fam replies only through `POST /accounts/:id/messages/reply`
- bump the add-on with `bun homeassistant-addon/bump-addon-version.ts`

This workflow force-updates `chore/upstream-sync` on each run. Resolve on another branch if a manual fix needs to survive the next run.

### Conflicted files

```
__FILES__
```
