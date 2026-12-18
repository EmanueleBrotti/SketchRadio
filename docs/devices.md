# Devices (Raspberry Pi, embedded, other apps)

A device is a client that **only listens**: it connects to the same websocket (`/api/ws`) with a secret token (instead of a session cookie).

## Rules

- It receives the state and can send `resync` commands (`add` and `voteSkip` are `FORBIDDEN`).
- It does **not** count as a listener (listener counter and skip thresholds ignore it).
- A second connection with the same token closes the first (close code `4001`).
- Revoking a device closes its connection immediately (close code `4003`) and makes the token useless (`401`).
- Tokens are 256 random bits (`srd_` + 64 hex chars). Only their SHA-256 hash is stored.
- After `DEVICE_FAILS_PER_HOUR` (20) failures an IP gets `429` for an hour (bad-formed tokens are rejected instantly).
- Expiration is checked when connecting: an already connected device is not kicked when its token expires (revoke it instead).

## Managing devices (admin)

```bash
H="Authorization: Bearer $ADMIN_TOKEN"; B=https://schizzoradio.schizzoradio.workers.dev #change B with your domain if you redeploy / fork this site

curl -H "$H" -X POST $B/admin/devices -d '{"name":"example"}'          # the token is shown ONCE
curl -H "$H" -X POST $B/admin/devices -d '{"name":"test","expiresInDays":30}'    # expiry is optional
curl -H "$H" $B/admin/devices                                                    # list: connected, last_seen, revoked_at
curl -H "$H" -X POST $B/admin/devices/revoke -d '{"id":"<id>"}'                  # revoke + disconnect
```

## Trying it

```bash
cd worker
SCHIZZO_URL=https://schizzoradio.schizzoradio.workers.dev DEVICE_TOKEN=(DEVICE_TOKEN) node scripts/device-listen.mjs
```

`scripts/device-listen.mjs` is a minimal client to test the connection.
