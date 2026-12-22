**Owner:** Platform Operations
**Review date:** 2027-03-21

# API keys exposed in Prometheus labels

Before issue #1125 was fixed, `rate_limit_decisions_total` carried the raw
`X-API-Key` header in its `tenant` label and `/metrics` had no authentication.
Treat every key ever sent to an affected version as compromised, including
admin keys.

## 1. Stop the exposure

1. Set `METRICS_AUTH_TOKEN` on the API and the matching bearer credential on the
   Prometheus scrape job. In production the API refuses `/metrics` without it.
2. Deploy the fixed API to every replica. The old series stay in a process's
   registry until it restarts.
3. Confirm no `tenant` label is left:

   ```bash
   curl -fsS -H "Authorization: Bearer $METRICS_AUTH_TOKEN" "$API_URL/metrics" \
     | grep '^rate_limit_decisions_total' | grep -c 'tenant='   # expect 0
   ```

## 2. Rotate the keys

Do this before purging: the series are the record of which keys were exposed.

1. List the exposed keys. The output contains secrets, so keep it off shared
   terminals, tickets and chat.

   ```bash
   curl -fsS "$PROM_URL/api/v1/label/tenant/values" \
     --data-urlencode 'match[]=rate_limit_decisions_total' -G
   ```

2. Rotate admin keys first, then every other listed key, through the admin API
   or `/api/v1/keys` self-service. Rotation keeps the tenant ID, so webhooks,
   dead letters and usage stay with their owner.
3. Rotate keys seeded through `API_KEYS` or `ADMIN_API_KEY` at their source.
4. Review the audit log for use of the exposed keys from unexpected addresses.

## 3. Purge the series

1. Prometheus must run with `--web.enable-admin-api`; turn it off afterwards.

   ```bash
   curl -fsS -X POST -g \
     "$PROM_URL/api/v1/admin/tsdb/delete_series?match[]=rate_limit_decisions_total{tenant!=\"\"}"
   curl -fsS -X POST "$PROM_URL/api/v1/admin/tsdb/clean_tombstones"
   ```

2. Repeat on every Prometheus replica. Delete the same selector from any
   remote-write store (Thanos, Mimir, Cortex and so on) with that system's tool.
3. Delete or expire TSDB snapshots, backups and Grafana snapshots that contain
   the metric.

## 4. Verify

- The label query in step 2 returns an empty list on every store.
- An exposed key now gets `401 INVALID_API_KEY`.
- Record the rotation and purge times in the incident ticket, without key values.
