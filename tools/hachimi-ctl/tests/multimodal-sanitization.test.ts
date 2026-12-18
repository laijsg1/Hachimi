import { describe, expect, it } from 'vitest'
import {
  isSensitiveScreenState,
  REDACTED_MARKER,
  redactForLlmAndArtifacts,
  redactUnknown,
  sanitizeDomObservation,
} from '../src/multimodal-sanitization.ts'
import type { DomObservation } from '../src/multimodal-types.ts'

describe('multimodal-sanitization', () => {
  it('scrubs canary secrets, bearer tokens, WS tickets, pairing bundles, cookies, and vault keys from text and URLs', () => {
    const canaryBearer = 'hcm_canary_bearer_9f8e7d6c5b4a'
    const canaryOps = 'hcm_canary_ops_776655443322'
    const canaryControl = 'hcm_canary_composio_1122334455'
    const canaryVault = 'hcm_canary_vault_aabbccddeeff'
    const canaryB64 = Buffer.from(canaryVault, 'utf8').toString('base64')
    const dynamicPem = [
      '-----BEGIN ', 'PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC\n-----END ', 'PRIVATE KEY-----',
    ].join('')
    const dynamicProviderTok = ['sk', '-test-9876543210abcdefghijklmnop'].join('')

    const raw = [
      `Authorization: Bearer ${canaryBearer}`,
      `ws://127.0.0.1:4100/ws?ticket=hcm_ws_ticket_99887766&token=${canaryOps}`,
      'Pairing bundle: hachimi-pair-v1:eyJnYXRld2F5IjoiaHR0cDovLzEyNy4wLjAuMSIsInRva2VuIjoic2VjcmV0In0=',
      'Cookie: session_id=abc123def456; csrf=xyz789',
      `composioControlToken=${canaryControl}`,
      `vaultKeyBase64=${canaryB64}`,
      `key=${dynamicProviderTok}`,
      dynamicPem,
    ].join('\n')

    const redacted = redactForLlmAndArtifacts(raw, [canaryBearer, canaryOps, canaryControl, canaryVault])

    expect(redacted).not.toContain(canaryBearer)
    expect(redacted).not.toContain(canaryOps)
    expect(redacted).not.toContain(canaryControl)
    expect(redacted).not.toContain(canaryVault)
    expect(redacted).not.toContain(canaryB64)
    expect(redacted).not.toContain('hcm_ws_ticket_99887766')
    expect(redacted).not.toContain('eyJnYXRld2F5')
    expect(redacted).not.toContain('abc123def456')
    expect(redacted).not.toContain(dynamicProviderTok)
    expect(redacted).not.toContain('MIIEvQIBADANBgkqhki')
    expect(redacted).toContain(REDACTED_MARKER)
  })

  it('deeply redacts nested JSON structures and handles circular references safely', () => {
    const canarySecret = 'hcm_canary_nested_554433221100'
    const payload: Record<string, unknown> = {
      step: 3,
      headers: {
        authorization: `Bearer ${canarySecret}`,
        'set-cookie': 'hachimi_sid=secret_cookie_val; HttpOnly',
      },
      nested: {
        opsToken: 'ops_plain_value_999',
        composioControlToken: 'ctrl_plain_value_888',
        vaultKey: 'vault_plain_value_777',
        url: `http://127.0.0.1:4200/api?wsTicket=tkt_12345&secret=${canarySecret}`,
        safeNote: 'Table rendered cleanly in dark mode',
      },
    }
    payload.self = payload

    const sanitized = redactUnknown(payload, [canarySecret])
    const serialized = JSON.stringify(sanitized)

    expect(serialized).not.toContain(canarySecret)
    expect(serialized).not.toContain('secret_cookie_val')
    expect(serialized).not.toContain('ops_plain_value_999')
    expect(serialized).not.toContain('ctrl_plain_value_888')
    expect(serialized).not.toContain('vault_plain_value_777')
    expect(serialized).not.toContain('tkt_12345')
    expect(serialized).toContain('Table rendered cleanly in dark mode')
    expect(serialized).toContain('[Circular]')
  })

  it('detects sensitive pairing QR screens and credential forms without false positives on normal chat pages', () => {
    const pairingDom: Pick<DomObservation, 'elements' | 'visibleTextSample' | 'title'> = {
      title: 'Device Pairing',
      visibleTextSample: 'Scan this QR code or copy hachimi-pair-v1:abc123def4567890 to link a device.',
      elements: [],
    }
    const pairingCheck = isSensitiveScreenState(pairingDom, 'http://127.0.0.1:4100/settings/pair')
    expect(pairingCheck.sensitive).toBe(true)
    expect(pairingCheck.reasons).toContain('sensitive_url_route')
    expect(pairingCheck.reasons).toContain('pairing_bundle_visible')

    const passwordFormDom: Pick<DomObservation, 'elements' | 'visibleTextSample' | 'title'> = {
      title: 'Connect Account',
      visibleTextSample: 'Enter credentials to continue',
      elements: [
        {
          id: 'obs_1:0',
          obsId: 'obs_1',
          index: 0,
          tag: 'input',
          role: 'input:password',
          name: 'Vault Password',
          disabled: false,
          visible: true,
          frameUrl: 'http://127.0.0.1:4100/connect',
          bbox: { x: 10, y: 10, width: 200, height: 40 },
        },
      ],
    }
    const passwordCheck = isSensitiveScreenState(passwordFormDom, 'http://127.0.0.1:4100/connect')
    expect(passwordCheck.sensitive).toBe(true)
    expect(passwordCheck.reasons).toContain('credential_form_element')

    const normalDom: Pick<DomObservation, 'elements' | 'visibleTextSample' | 'title'> = {
      title: 'Hachimi Chat',
      visibleTextSample: 'Welcome back. Here is your quarterly comparison table.',
      elements: [
        {
          id: 'obs_2:0',
          obsId: 'obs_2',
          index: 0,
          tag: 'button',
          role: 'button',
          name: 'Send message',
          disabled: false,
          visible: true,
          frameUrl: 'http://127.0.0.1:4100/',
          bbox: { x: 10, y: 800, width: 100, height: 36 },
        },
      ],
    }
    const normalCheck = isSensitiveScreenState(normalDom, 'http://127.0.0.1:4100/')
    expect(normalCheck.sensitive).toBe(false)
    expect(normalCheck.reasons).toEqual([])
  })

  it('flags pages rendering Authorization: Bearer, ticket=, vaultKey, or registered extraSecrets and sanitizes full DomObservation (P1-1, P2-13)', () => {
    const canary = 'hcm_canary_rendered_on_dom_991122'
    const domWithBearer: Pick<DomObservation, 'elements' | 'visibleTextSample' | 'title'> = {
      title: 'Debug View',
      visibleTextSample: `Header Authorization: Bearer ${canary} and ticket=tkt_987654`,
      elements: [],
    }
    const bearerCheck = isSensitiveScreenState(domWithBearer, 'http://127.0.0.1:4100/', [canary])
    expect(bearerCheck.sensitive).toBe(true)
    expect(bearerCheck.reasons).toContain('bearer_token_visible')
    expect(bearerCheck.reasons).toContain('ws_ticket_visible')
    expect(bearerCheck.reasons).toContain('registered_secret_visible')

    const jsonLine = '{"token":"tok_abc12345","ticket":"tkt_xyz98765","vaultKeyBase64":"dmF1bHQxMjM0"}'
    const redactedJson = redactForLlmAndArtifacts(jsonLine)
    expect(redactedJson).not.toContain('tok_abc12345')
    expect(redactedJson).not.toContain('tkt_xyz98765')
    expect(redactedJson).not.toContain('dmF1bHQxMjM0')

    const fullObs: DomObservation = {
      obsId: 'obs_1',
      capturedAt: new Date().toISOString(),
      url: `http://127.0.0.1:4100/?ticket=${canary}`,
      title: `Secret ${canary}`,
      viewport: { width: 1440, height: 900 },
      theme: 'dark',
      locale: 'en-US',
      dialogVisible: false,
      sensitiveScreen: true,
      sensitiveReasons: ['registered_secret_visible'],
      elements: [
        {
          id: 'obs_1:0',
          obsId: 'obs_1',
          index: 0,
          tag: 'button',
          role: 'button',
          name: `Copy ${canary}`,
          disabled: false,
          visible: true,
          frameUrl: 'http://127.0.0.1:4100/',
          bbox: { x: 0, y: 0, width: 100, height: 40 },
        },
      ],
      geometry: {
        viewportWidth: 1440,
        viewportHeight: 900,
        docScrollWidth: 1440,
        docOverflowPx: 0,
        settled: true,
        clippedContainers: [{ selectorHint: `div.token-${canary}`, overflowX: 12, overflowY: 0 }],
        tables: [],
      },
      visibleTextSample: `Bearer ${canary}`,
    }

    const sanitized = sanitizeDomObservation(fullObs, [canary])
    const dumped = JSON.stringify(sanitized)
    expect(dumped).not.toContain(canary)
    expect(sanitized.elements[0]?.name).toBe('[REDACTED_SENSITIVE_ELEMENT]')
    expect(sanitized.visibleTextSample).toBe('[SENSITIVE SCREEN REDACTED]')
  })
})
