import { openClientSecureChannel } from '@getpaseo/relay/e2ee';

export function parseOffer(input) {
  const code = input.replace(/^https:\/\/app\.paseo\.sh\/?#offer=|^#?offer=/i, '');
  if (!/^[\w+/-]+={0,2}$/.test(code) || code.length > 4096) throw Error('Invalid code');
  const offer = JSON.parse(atob(code.replace(/-/g, '+').replace(/_/g, '/')));
  const { serverId, daemonPublicKeyB64, relay } = offer;
  if (offer.v !== 2 || !/^srv_[\w-]+$/.test(serverId) ||
      !/^[A-Za-z0-9+/]{43}=$/.test(daemonPublicKeyB64) ||
      !['relay.paseo.sh:443', 'relay.paseo.sh'].includes(relay?.endpoint) ||
      relay.useTls !== true || ![undefined, 'legacy', 'protected'].includes(offer.minimumSecurityMode)) {
    throw Error('Unsupported relay');
  }
  return { serverId, daemonPublicKeyB64 };
}

// The relay sees the routing ID. Only the authenticated daemon gets the hello and task.
export function session(config, request) {
  return new Promise((resolve, reject) => {
    let socket, channel, sent = false, done = false;
    // Pebble owns the request deadline. Its plugin runtime has no JS timers.
    function finish(error, result) {
      if (done) return;
      done = true;
      socket?.close();
      if (error) reject({ code: error, sent: sent && request?.type === 'agent.create.request', messageSent: sent && request?.type === 'send_agent_message_request' });
      else resolve(result);
    }
    function fail() { finish('CONNECTION'); }
    function receive(data) {
      if (done || typeof data !== 'string') return;
      let frame;
      try { frame = JSON.parse(data); } catch { return; }
      const message = frame?.type === 'session' ? frame.message : frame;
      if (!message) return;
      const { type, payload } = message;
      if (type === 'hello.rejected') {
        finish(/password/.test(message.reason) ? 'AUTH' : 'REJECTED');
      } else if (!sent && type === 'status' && payload?.status === 'server_info') {
        if (payload.serverId !== config.serverId) return finish('IDENTITY');
        config.hostname = payload.hostname;
        if (!request) return finish(null, payload);
        sent = true;
        channel.send(JSON.stringify({ type: 'session', message: request })).catch(fail);
      } else if (sent && payload?.requestId === request.requestId &&
          ['rpc_error', 'send_agent_message_response', 'agent.create.response', 'fetch_workspaces_response', 'fetch_agents_response'].includes(type)) {
        finish(null, payload);
      }
    }

    socket = new WebSocket('wss://relay.paseo.sh/ws?role=client&serverId=' + encodeURIComponent(config.serverId) + '&v=2');
    socket.binaryType = 'arraybuffer';
    socket.onerror = fail;
    socket.onclose = fail;
    socket.onopen = async () => {
      if (done) return;
      const transport = {
        send: data => socket.send(data),
        close: () => socket.close(),
      };
      socket.onmessage = ({ data }) => transport.onmessage?.({ data, isBinary: typeof data !== 'string' });
      socket.onclose = ({ code, reason }) => {
        transport.onclose?.(code, reason);
        fail();
      };
      try {
        channel = await openClientSecureChannel(transport, {
          daemonPublicKeyB64: config.daemonPublicKeyB64,
          minimumMode: 'protected',
          events: { onmessage: receive, onclose: fail, onerror: fail },
        });
        const hello = {
          type: 'hello', clientId: config.clientId, clientType: 'mobile', protocolVersion: 1,
          capabilities: { hello_rejection: true, evolvable_hello_rejection: true },
        };
        if (config.password) hello.auth = { kind: 'password', password: config.password };
        await channel.send(JSON.stringify(hello));
      } catch { fail(); }
    };
  });
}
