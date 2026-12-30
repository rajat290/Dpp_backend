import test from 'node:test';
import assert from 'node:assert/strict';
import { runMockAdapter, type MockProvider } from '../../lib/integrations/mock-adapters';
import { normalizeProviderRecord, runIntegrationSync, validateCanonicalRecord } from '../../lib/integrations/sync-engine';

const providers: MockProvider[] = ['sap','oracle','dynamics','salesforce'];

test('all four account-free adapters normalize realistic provider records', () => {
  for (const provider of providers) {
    const result = runMockAdapter(provider);
    assert.equal(result.outcome, 'success');
    assert.ok(result.recordsRead >= 3);
    assert.equal(result.recordsCreated, result.records.length);
    assert.ok(result.records.every((record) => record.externalId.length > 0 && record.name.length > 0));
  }
});

test('partial scenario imports valid records and reports skipped records', () => {
  for (const provider of providers) {
    const result = runMockAdapter(provider, 'partial');
    assert.equal(result.outcome, 'partial');
    assert.ok(result.recordsCreated > 0);
    assert.ok(result.recordsSkipped > 0);
    assert.ok(result.warnings.length > 0);
    assert.ok(result.records.every((record) => record.status === 'ready'));
  }
});

test('failed scenario imports no records and reports a simulated provider timeout', () => {
  for (const provider of providers) {
    const result = runMockAdapter(provider, 'failure');
    assert.equal(result.outcome, 'failed');
    assert.equal(result.recordsCreated, 0);
    assert.equal(result.records.length, 0);
    assert.equal(result.recordsSkipped, result.recordsRead);
    assert.match(result.warnings.join(' '), /HTTP 504/);
  }
});

test('CRM adapter maps buyer accounts, contacts and opportunities', () => {
  const result = runMockAdapter('salesforce');
  assert.deepEqual(result.records.map((record) => record.recordType), ['buyer_account','contact','opportunity']);
});

test('ERP providers map provider-specific fields into common FibraTrace fields', () => {
  const sap = runIntegrationSync('sap','workspace-a');
  const oracle = runIntegrationSync('oracle','workspace-a');
  const dynamics = runIntegrationSync('dynamics','workspace-a');
  assert.equal(sap.records.find((r) => r.recordType === 'purchase_order')?.attributes.orderNumber, '4500098214');
  assert.equal(oracle.records.find((r) => r.recordType === 'purchase_order')?.attributes.orderNumber, '880031');
  assert.equal(dynamics.records.find((r) => r.recordType === 'purchase_order')?.attributes.orderNumber, '000781');
  assert.ok(sap.records.find((r) => r.recordType === 'supplier')?.attributes.country === 'India');
});

test('CRM records normalize buyer account, contact and opportunity fields', () => {
  const result = runIntegrationSync('salesforce','workspace-a');
  const contact = result.records.find((r) => r.recordType === 'contact');
  const opportunity = result.records.find((r) => r.recordType === 'opportunity');
  assert.equal(contact?.attributes.jobTitle, 'Sustainable Sourcing Manager');
  assert.equal(opportunity?.attributes.currency, 'EUR');
});

test('same tenant and provider source key is idempotent across repeated syncs', () => {
  const first = runIntegrationSync('sap','workspace-a');
  const second = runIntegrationSync('sap','workspace-a',new Set(first.nextKnownKeys));
  assert.equal(first.recordsCreated,4);
  assert.equal(second.recordsCreated,0);
  assert.equal(second.duplicates,4);
  assert.equal(second.recordsSkipped,4);
});

test('the same external ID remains isolated across tenants', () => {
  const first = runIntegrationSync('sap','workspace-a');
  const otherTenant = runIntegrationSync('sap','workspace-b',new Set(first.nextKnownKeys));
  assert.equal(otherTenant.recordsCreated,4);
  assert.equal(otherTenant.duplicates,0);
});

test('partial sync retries once and holds records flagged for review', () => {
  const result = runIntegrationSync('oracle','workspace-a',new Set(),'partial');
  assert.equal(result.attempts,2);
  assert.equal(result.outcome,'partial');
  assert.ok(result.needsReview > 0);
  assert.ok(result.records.every((record) => record.validation === 'ready'));
});

test('provider timeout exhausts three attempts without importing records', () => {
  const result = runIntegrationSync('dynamics','workspace-a',new Set(),'failure');
  assert.equal(result.attempts,3);
  assert.equal(result.outcome,'failed');
  assert.equal(result.recordsCreated,0);
  assert.equal(result.records.length,0);
});

test('required-field validation catches missing purchase-order currency', () => {
  const source = runMockAdapter('sap').records.find((r) => r.recordType === 'purchase_order');
  assert.ok(source);
  const canonical = normalizeProviderRecord('sap','workspace-a',{...source,attributes:{...source.attributes,currency:null}});
  assert.deepEqual(validateCanonicalRecord(canonical),['currency']);
});

test('idempotency keys include tenant, provider, record type and source identifier', () => {
  const source = runMockAdapter('sap').records[0];
  const first = normalizeProviderRecord('sap','workspace-a',source);
  const otherProvider = normalizeProviderRecord('oracle','workspace-a',source);
  const otherTenant = normalizeProviderRecord('sap','workspace-b',source);
  assert.notEqual(first.idempotencyKey,otherProvider.idempotencyKey);
  assert.notEqual(first.idempotencyKey,otherTenant.idempotencyKey);
});

test('invalid payload scenario rejects blank required names for every provider', () => {
  for (const provider of providers) {
    const result = runIntegrationSync(provider,'workspace-validation',new Set(),'invalid');
    assert.equal(result.outcome,'partial');
    assert.equal(result.invalid,1);
    assert.equal(result.recordsCreated,result.recordsRead-1);
    assert.ok(result.warnings.some((warning) => warning.includes('name')));
  }
});
