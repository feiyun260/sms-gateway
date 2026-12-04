# SMS Gateway

[简体中文](./README.zh-CN.md) | English

A lightweight, self-hosted unified SMS gateway designed for multi-project teams and indie developers.

## Why SMS Gateway?

When you maintain multiple services, integrating SMS SDKs everywhere quickly becomes painful: switching providers requires updating every app, retry storms drain quotas, and auditing failures across projects is fragmented.

SMS Gateway centralizes SMS delivery behind one simple, secure HTTP API:

- **Pluggable Providers**: Swap or extend SMS providers (Mock, Aliyun, Tencent Cloud, custom adapters) without touching upstream apps.
- **Built-in Protection**: Request signing, IP allowlist, `request_id` idempotency, per-partner rate limiting, concurrency semaphore, and provider health circuit breaker.
- **Template & Audit Trail**: Centralized template rendering, phone number masking, delivery report tracking, and a lightweight built-in admin dashboard.

## Status

Repository scaffold initialized. See [docs/CURRENT.md](./docs/CURRENT.md) for the architecture baseline and v0.1 roadmap.

## Quick Verification

```bash
npm run check
```

## Compliance & Disclaimer

This software is intended solely for legitimate transactional and verification SMS delivery via authorized carrier/cloud SMS providers. Users are solely responsible for complying with local telecommunications regulations and anti-spam laws.

## License

[MIT](./LICENSE)
