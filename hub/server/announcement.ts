/**
 * @file announcement.ts
 * @brief LAN-only Home discovery for a standalone hub. Docker uses its host's published port.
 */
import { createSocket } from 'node:dgram';
import type { Server } from 'node:http';
import { networkInterfaces } from 'node:os';
import type { Product } from '../shared/types.js';
import type { HubConfig } from './config.js';

const group = '239.255.42.73';
const announcementPort = 40737;

// Advertising is optional. Losing a network interface while sending a packet
// must never interrupt the local web server or PLC commands.
/** @brief Publish the local hub identity to the discovery socket. */
function publish(message: Buffer, address: string, loopback: boolean) {
  const socket = createSocket('udp4');
  socket.unref();
  const close = () => {
    try {
      socket.close();
    } catch {
      /* The socket may already be closed. */
    }
  };
  socket.once('error', close);
  socket.bind(0, address, () => {
    try {
      if (!loopback) {
        socket.setMulticastTTL(1);
        socket.setMulticastInterface(address);
      }
      socket.send(message, announcementPort, loopback ? '127.0.0.1' : group, close);
    } catch {
      close();
    }
  });
}

/** @brief Announce a standalone hub on the local network. */
export function announceHub(server: Server, config: HubConfig, product: Product) {
  if (process.env.FCPLCN_HUB_ANNOUNCE === '0') return;
  const message = Buffer.from(product.id + '-hub/1 ' + config.port);
  const bind = config.host === 'localhost' ? '127.0.0.1' : config.host;
  function send() {
    let interfaces;
    try {
      interfaces = networkInterfaces();
    } catch {
      return;
    }
    for (const nic of Object.values(interfaces).flat()) {
      if (!nic || nic.family !== 'IPv4') continue;
      if (bind === '0.0.0.0' ? nic.internal : nic.address !== bind) continue;
      if (!/^(?:10|127|192\.168|172\.(?:1[6-9]|2\d|3[01])|169\.254)\./.test(nic.address)) continue;
      try {
        publish(message, nic.address, nic.internal);
      } catch {
        /* Retry on the next tick. */
      }
    }
  }
  send();
  const interval = setInterval(send, 2500).unref();
  server.once('close', () => clearInterval(interval));
}
