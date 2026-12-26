import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function getLanAddresses() {
  const interfaces = os.networkInterfaces();
  const addresses = [];
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name] || []) {
      if (iface.family === 'IPv4' && !iface.internal) {
        addresses.push({ interface: name, address: iface.address });
      }
    }
  }
  return addresses;
}

export function ensureTlsCert(certDir) {
  const keyPath = path.join(certDir, 'key.pem');
  const certPath = path.join(certDir, 'cert.pem');
  const sanPath = path.join(certDir, 'san.cnf');

  if (fs.existsSync(keyPath) && fs.existsSync(certPath)) {
    return {
      key: fs.readFileSync(keyPath),
      cert: fs.readFileSync(certPath),
      generated: false,
    };
  }

  fs.mkdirSync(certDir, { recursive: true });

  const lanIps = getLanAddresses().map((entry) => entry.address);
  const altNames = [
    'DNS.1 = localhost',
    'IP.1 = 127.0.0.1',
    ...lanIps.map((ip, idx) => `IP.${idx + 2} = ${ip}`),
  ].join('\n');

  const config = `[req]
default_bits = 2048
prompt = no
default_md = sha256
x509_extensions = v3_req
distinguished_name = dn

[dn]
CN = MeshSync3D Local Hub

[v3_req]
subjectAltName = @alt_names
basicConstraints = CA:FALSE
keyUsage = digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth

[alt_names]
${altNames}
`;

  fs.writeFileSync(sanPath, config, 'utf8');

  try {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-nodes',
        '-days',
        '365',
        '-newkey',
        'rsa:2048',
        '-keyout',
        keyPath,
        '-out',
        certPath,
        '-config',
        sanPath,
      ],
      { stdio: 'pipe' }
    );

    return {
      key: fs.readFileSync(keyPath),
      cert: fs.readFileSync(certPath),
      generated: true,
    };
  } catch (err) {
    console.warn('[MeshSync] Could not generate self-signed TLS cert via openssl:', err.message);
    return null;
  }
}
