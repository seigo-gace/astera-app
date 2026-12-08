import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TgserverNativeV1ProvisioningClient,
  TgserverNativeV1ProvisioningError,
} from './tgserver-native-v1-provisioning-client.js';

function client(fetchImpl: typeof fetch) {
  return new TgserverNativeV1ProvisioningClient({
    origin: 'http://tgserver-vnext:8080',
    controlToken: 'control-token',
    timeoutMs: 5000,
  }, fetchImpl);
}

test('credential transport failure is explicitly ambiguous and must not be blindly retried', async () => {
  const provisioning = client(async () => {
    throw new Error('connection_lost_after_send');
  });
  await assert.rejects(
    () => provisioning.issueObjectCredential({ tenantId: 'app-service', namespaceId: 'ns-user-opaque', idempotencyKey: 'issuance-1' }),
    (error: unknown) => error instanceof TgserverNativeV1ProvisioningError
      && error.code === 'TGS_CONTROL_CREDENTIAL_ISSUE_AMBIGUOUS'
      && error.mayHaveCommitted === true,
  );
});

test('successful HTTP with unusable credential evidence is also marked may-have-committed', async () => {
  const provisioning = client(async () => new Response(JSON.stringify({
    token: 'token',
    credential: {
      credential_id: 'cred-1',
      tenant_id: 'wrong-tenant',
      namespace_id: 'ns-user-opaque',
      scopes: ['object:read', 'object:write'],
      state: 'ACTIVE',
    },
  }), { status: 201, headers: { 'content-type': 'application/json' } }));
  await assert.rejects(
    () => provisioning.issueObjectCredential({ tenantId: 'app-service', namespaceId: 'ns-user-opaque', idempotencyKey: 'issuance-1' }),
    (error: unknown) => error instanceof TgserverNativeV1ProvisioningError
      && error.code === 'TGS_CONTROL_CREDENTIAL_IDENTITY_MISMATCH'
      && error.mayHaveCommitted === true,
  );
});

test('definite control rejection remains non-ambiguous', async () => {
  const provisioning = client(async () => new Response(JSON.stringify({
    status: 'rejected',
    code: 'CONTROL_FORBIDDEN',
  }), { status: 403, headers: { 'content-type': 'application/json' } }));
  await assert.rejects(
    () => provisioning.issueObjectCredential({ tenantId: 'app-service', namespaceId: 'ns-user-opaque', idempotencyKey: 'issuance-1' }),
    (error: unknown) => error instanceof TgserverNativeV1ProvisioningError
      && error.code === 'CONTROL_FORBIDDEN'
      && error.mayHaveCommitted === false,
  );
});

test('response loss and HTTP 503 can be recovered using the original issuance key across client instances', async () => {
  const seen: Array<string | null> = [];
  const input = { tenantId: 'app-service', namespaceId: 'ns-user-opaque', idempotencyKey: 'durable-issuance-1' };
  const fetchImpl: typeof fetch = async (_url, init) => {
    seen.push(new Headers(init?.headers).get('idempotency-key'));
    if (seen.length === 1) throw new Error('response_lost');
    if (seen.length === 2) return new Response(JSON.stringify({ code: 'UNAVAILABLE' }), { status: 503 });
    return new Response(JSON.stringify({ token: 'same-token', credential: { credential_id: 'cred-1', tenant_id: input.tenantId, namespace_id: input.namespaceId, scopes: ['object:read', 'object:write'], state: 'ACTIVE' } }), { status: 200 });
  };
  for (let attempt = 0; attempt < 2; attempt++) await assert.rejects(() => client(fetchImpl).issueObjectCredential(input), (error: unknown) => error instanceof TgserverNativeV1ProvisioningError && error.mayHaveCommitted);
  assert.equal((await client(fetchImpl).issueObjectCredential(input)).credentialId, 'cred-1');
  assert.deepEqual(seen, ['durable-issuance-1', 'durable-issuance-1', 'durable-issuance-1']);
});
