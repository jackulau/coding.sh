# Floo

[Floo](https://getfloo.com) runs production web apps for agents, with managed Postgres, secrets
and logs. There is no Floo template or deploy button; your agent creates the app and the database
through Floo's MCP server and deploys the repo's Dockerfile. The store is the app's Floo Postgres
database. Blobs go to the same database.

Connect your agent to the remote Floo MCP server first: Streamable HTTP at
`https://api.getfloo.com/mcp`, with OAuth or an `Authorization: Bearer` header carrying your Floo
API key (`FLOO_KEY`). The [Floo MCP guide](https://getfloo.com/docs/guides/mcp) has the setup for
each client.

## 3 steps

1. **Make keys** (see [README.md](README.md#point-it-at-a-database-in-3-steps)). This recipe sets
   no volume, so serve cannot keep first-start keys across deploys.
2. **Create the app and its database.** Ask your agent to create a Floo app from your fork of
   coding.sh, built from the repo's `Dockerfile`, with a managed Postgres database, one replica,
   and these environment variables and secrets:

   ```
   CODING_SH_STORE_URL=postgres://…
   CODING_SH_INGEST_KEYS=myapp:csh_ik_…
   CODING_SH_READ_KEYS=*:csh_rk_…
   CODING_SH_TRUST_PROXY=1
   ```

   `CODING_SH_STORE_URL` is the connection string of the app's Floo Postgres database. If Floo
   already exposes that database as `DATABASE_URL`, serve picks it up on its own and the store URL
   can be left unset.
3. **Deploy**, then check `https://<your-app-domain>/readyz` for
   `{"ok":true,"store":"postgres",…}`.

Send traces with `CODING_SH_URL=https://<your-app-domain>` and open
`https://<your-app-domain>/?t=csh_rk_…`.

## Notes

- **One replica.** Keep the app at one replica. Only one replica ingests; more add nothing. With
  Postgres you can add read-only replicas that run `serve --role viewer`.
- **Port.** Serve listens on `PORT` when the platform sets it, and on 4318 otherwise. Route the
  app's public domain to that port.
- **Why `/healthz`.** If a deploy starts the new instance before stopping the old one, the old one
  still holds the single-writer lock, so the new one reports `/readyz` 503 (standby) until the old
  one stops, and a `/readyz` check would never pass. Point that kind of health check at `/healthz`,
  as on Railway and Render; clients retry the 503s during the handover. When the old instance
  stops first, check `/readyz`.
- **Connection.** Use a direct connection or a session pooler for the store URL. Transaction
  poolers break the session advisory lock that keeps one writer. Managed Postgres reached over the
  internet needs `?sslmode=require`.
- **Retention.** A small database fills up. Add `CODING_SH_RETENTION_DAYS=30` (or your number) to
  the app environment.
