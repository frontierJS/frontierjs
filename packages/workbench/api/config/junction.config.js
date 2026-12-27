// api/config/junction.config.js
//
// What Workbench declares about its API. It is one person's computer: the
// listener binds loopback (core/env.ts HOST) and the only origins are its own
// dev page's and the desktop shell's: that page is served from tauri://localhost
// (http://tauri.localhost on Windows), so without them every call from desktop/
// is refused before it reaches a service.

export default {
  app: {
    port: 5501,
    // A chat message carries up to five pasted images of 1MB each as base64
    // (web/src/lib/pasted-images.js), about 7MB. Junction's 256KB default refuses
    // one screenshot. The socket's frame bound follows maxBodySize;
    // maxPayloadLength is Bun's own 1MB ceiling, which closes with no reason, so
    // it sits above.
    http: { maxBodySize: 10 * 1024 * 1024, ws: { maxPayloadLength: 12 * 1024 * 1024 } },
  },

  middleware: {
    cors: {
      origins:     ['http://localhost:5508', 'http://127.0.0.1:5508', 'tauri://localhost', 'http://tauri.localhost'],
      credentials: true,
    },
  },
}
