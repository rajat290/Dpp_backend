import test from 'node:test';
import assert from 'node:assert/strict';
import { integrationRetryDelayMs, isRetryableIntegrationError } from '../src/integration-sync.worker';

test('background worker retry delay grows exponentially and is capped',()=>{
 assert.equal(integrationRetryDelayMs(1),5_000);
 assert.equal(integrationRetryDelayMs(2),10_000);
 assert.equal(integrationRetryDelayMs(3),20_000);
 assert.equal(integrationRetryDelayMs(20),15*60_000);
});

test('only transient provider and worker interruption errors are retryable',()=>{
 for(const code of ['SIMULATED_PROVIDER_TIMEOUT','PROVIDER_TIMEOUT','PROVIDER_RATE_LIMIT','PROVIDER_UNAVAILABLE','WORKER_INTERRUPTED','JOB_TIMEOUT']){
  assert.equal(isRetryableIntegrationError(code),true);
 }
 for(const code of ['SYNC_CONTEXT_MISSING','PROVIDER_ADAPTER_NOT_AVAILABLE','INVALID_PAYLOAD']){
  assert.equal(isRetryableIntegrationError(code),false);
 }
});
