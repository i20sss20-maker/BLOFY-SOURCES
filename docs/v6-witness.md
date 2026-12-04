# V6 independent witness on existing Sources service (candidate)

Disabled by default; this change adds no Railway resources and does not activate the engines. The existing service must have a single writer, independent availability from both engine nodes, a verified HTTPS endpoint, and a dedicated directory on its persistent volume. Do not share its catalog files with the witness. Measure resource use; existing billing can still change. Do not redeploy production until CI and maintenance/rollback arrangements are verified.

Set BLOFY_WITNESS_ENABLED=1 only after verifying the mounted volume and initializing a **new** private dedicated directory, never on an unexpected missing or restored journal. The three distinct 64-hex tokens must be generated securely and kept in the existing secret manager; never commit them. BLOFY_WITNESS_DATA_DIR must be the canonical absolute path to the directory, with permissions for the service user. Use BLOFY_WITNESS_CONTROLLER_TOKEN, BLOFY_WITNESS_HOSTBRR_TOKEN, BLOFY_WITNESS_LINODE_TOKEN. Keep the controller token out of the two engines.

An operator may explicitly initialize an independently verified new directory with:
```sh
node --input-type=module -e 'import {initializeEmptyJournal} from "./src/v6-witness.mjs"; initializeEmptyJournal(process.env.BLOFY_WITNESS_DATA_DIR)'
```
Never automate this at startup. A missing or invalid database fails closed. GET /v6/fence-journal with an engine token must return proof:false and a journal record; no actual power or owner operation occurs. Only the controller can reserve or record transitions; the journal intentionally has no release endpoint. It is not an authority for production fencing until a trusted external controller, restart/rejoin interlock, gateway coverage and actual independent fence evidence are implemented. Never promote PostgreSQL based on this journal alone.

Run node --test test/v6-witness.test.mjs and the normal repository suite. Existing catalog, accounts, current production routes, and engine settings must not change. Rollback by disabling the flag or restoring the previous deployment; retain the durable journal and reconcile state independently, never delete it to clear a lock.
