import test from 'node:test';
import assert from 'node:assert';
import { classifySyncError } from '../services/queue/errorClassifier.js';
import { JiraClient } from '../services/jira/jiraClient.js';
import { JiraConfig } from '../types/index.js';

test('Error Classification - Rate Limit (429)', async () => {
  const rateLimitErr = {
    response: {
      status: 429,
      headers: { 'retry-after': '75' },
      data: { message: 'Too many requests' }
    }
  };
  const rateLimitClass = classifySyncError(rateLimitErr);
  assert.strictEqual(rateLimitClass.isTransient, true);
  assert.strictEqual(rateLimitClass.isFatal, false);
  assert.strictEqual(rateLimitClass.category, 'RATE_LIMIT');
  assert.strictEqual(rateLimitClass.retryDelaySec, 75);
});

test('Error Classification - Atlassian AWS RDS CircuitBreaker OPEN', async () => {
  const circuitBreakerErr = {
    response: {
      status: 500,
      data: {
        message: "java.lang.RuntimeException: java.sql.SQLException: io.github.resilience4j.circuitbreaker.CallNotPermittedException: CircuitBreaker 'monarch-jira-prod-eu-16-as-013.cluster-cmc8i4hrm2ro.eu-west-1.rds.amazonaws.com' is OPEN and does not permit further calls",
        'status-code': 500
      }
    }
  };
  const cbClass = classifySyncError(circuitBreakerErr);
  assert.strictEqual(cbClass.isTransient, true);
  assert.strictEqual(cbClass.isFatal, false);
  assert.strictEqual(cbClass.category, 'UPSTREAM_OUTAGE');
  assert.ok(cbClass.sanitizedMessage.includes('CircuitBreaker OPEN'));
});

test('Error Classification - Postgres Connection Semaphore Timeout', async () => {
  const dbSemaphoreErr = {
    response: {
      status: 500,
      data: {
        message: "java.lang.RuntimeException: java.sql.SQLException: Timed out acquiring connection semaphore for jdbc:postgresql://10.19.149.164:5432/db-7542877a",
        'status-code': 500
      }
    }
  };
  const semClass = classifySyncError(dbSemaphoreErr);
  assert.strictEqual(semClass.isTransient, true);
  assert.strictEqual(semClass.isFatal, false);
  assert.strictEqual(semClass.category, 'UPSTREAM_OUTAGE');
  assert.ok(semClass.sanitizedMessage.includes('Database Connection Exhaustion'));
});

test('Error Classification - JQL SearchInternalException', async () => {
  const jqlErr = {
    response: {
      status: 500,
      data: {
        message: 'com.atlassian.jira.issue.search.vsearch.SearchInternalException: Failed to run query',
        'status-code': 500
      }
    }
  };
  const jqlClass = classifySyncError(jqlErr);
  assert.strictEqual(jqlClass.isTransient, true);
  assert.strictEqual(jqlClass.isFatal, false);
  assert.ok(jqlClass.sanitizedMessage.includes('JQL SearchInternalException'));
});

test('Error Classification - HTML 504 Gateway Timeout Sanitization', async () => {
  const htmlErr = {
    response: {
      status: 504,
      data: '<!DOCTYPE html><html lang="en"><head><title>504 Gateway Time-out (nginx)</title></head><body><h1>504 Gateway Time-out</h1></body></html>'
    }
  };
  const htmlClass = classifySyncError(htmlErr);
  assert.strictEqual(htmlClass.isTransient, true);
  assert.strictEqual(htmlClass.category, 'UPSTREAM_OUTAGE');
  assert.ok(htmlClass.sanitizedMessage.includes('504 Gateway Time-out (nginx)'));
  assert.ok(!htmlClass.sanitizedMessage.includes('<!DOCTYPE html>')); // Cleaned HTML
});

test('Error Classification - Fatal Client Errors (400, 401, 404)', async () => {
  const badReqErr = {
    response: {
      status: 400,
      data: {
        errors: {
          customfield_10191: "Field 'customfield_10191' cannot be set. It is not on the appropriate screen."
        }
      }
    }
  };
  const badReqClass = classifySyncError(badReqErr);
  assert.strictEqual(badReqClass.isFatal, true);
  assert.strictEqual(badReqClass.isTransient, false);
  assert.strictEqual(badReqClass.category, 'VALIDATION');
  assert.ok(badReqClass.sanitizedMessage.includes('cannot be set'));

  const authErr = { response: { status: 401, data: { message: 'Unauthorized' } } };
  const authClass = classifySyncError(authErr);
  assert.strictEqual(authClass.isFatal, true);
  assert.strictEqual(authClass.category, 'AUTH');

  const notFoundErr = { response: { status: 404, data: { message: 'Issue does not exist' } } };
  const notFoundClass = classifySyncError(notFoundErr);
  assert.strictEqual(notFoundClass.isFatal, true);
  assert.strictEqual(notFoundClass.category, 'NOT_FOUND');
});

test('Error Classification - Network & Socket Errors', async () => {
  const connResetErr = { code: 'ECONNRESET', message: 'Connection reset by peer' };
  const netClass = classifySyncError(connResetErr);
  assert.strictEqual(netClass.isTransient, true);
  assert.strictEqual(netClass.category, 'NETWORK_ERROR');

  // A TLS handshake aborted by the provider is a transient network failure, not an unknown error.
  for (const code of ['EPROTO', 'EPIPE', 'ECONNABORTED']) {
    const tlsClass = classifySyncError({ code, message: `write ${code} error:0A000410:SSL routines:ssl3_read_bytes:ssl/tls alert handshake failure` });
    assert.strictEqual(tlsClass.isTransient, true, code);
    assert.strictEqual(tlsClass.category, 'NETWORK_ERROR', code);
  }
});

test('JiraClient - Editmeta Pre-flight Validation', async () => {
  const mockConfig: JiraConfig = {
    baseUrl: 'https://test.atlassian.net',
    email: 'sync@example.com',
    apiToken: 'test-token'
  };
  const jiraClient = new JiraClient(mockConfig);

  let editMetaRequests = 0;
  (jiraClient as any).client = {
    get: async (url: string) => {
      editMetaRequests++;
      assert.strictEqual(url, '/rest/api/3/issue/DEMO-12500/editmeta');
      return {
        data: {
          fields: {
            summary: { required: true, name: 'Summary' },
            customfield_10191: { required: false, name: 'Category' },
            customfield_10180: { required: false, name: 'Group' }
          }
        }
      };
    }
  };

  // Fetch and cache editmeta over the mocked transport
  const editMeta = await jiraClient.getEditMeta('DEMO-12500');
  assert.ok(editMeta.customfield_10191);
  assert.strictEqual(editMetaRequests, 1);

  const fieldsAttempted = {
    summary: 'Updated Title',
    customfield_10191: { id: '10279' },
    customfield_10180: { id: '10257' },
    customfield_99999_invalid: 'Will fail if sent'
  };

  const validationResult = await jiraClient.validateFieldsAgainstEditMeta('DEMO-12500', fieldsAttempted);
  assert.strictEqual(editMetaRequests, 1);
  assert.strictEqual(validationResult.droppedFields.length, 1);
  assert.strictEqual(validationResult.droppedFields[0], 'customfield_99999_invalid');
  assert.ok(validationResult.validFields['summary']);
  assert.ok(validationResult.validFields['customfield_10191']);
  assert.ok(validationResult.validFields['customfield_10180']);
  assert.strictEqual(validationResult.validFields['customfield_99999_invalid'], undefined);
});
