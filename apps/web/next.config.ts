import path from 'node:path';
import type { NextConfig } from 'next';

export default {
  poweredByHeader: false,
  // Los adjuntos atraviesan el proxy y WhatsApp admite hasta 100 MB; la API pone el límite de cada tipo.
  experimental: { proxyClientMaxBodySize: '101mb' },
  turbopack: { root: path.join(import.meta.dirname, '../..') },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'no-referrer' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(self)' },
          { key: 'Strict-Transport-Security', value: 'max-age=31536000' },
        ],
      },
    ];
  },
} satisfies NextConfig;
