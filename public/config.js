// Where the matchmaking/WebRTC backend lives.
//
// Leave this empty when the UI and the server are served from the same host
// (the default: `npm start` → http://localhost:3000).
//
// If you host the UI on Vercel and the Node server somewhere else (Render,
// Fly, a VPS…), put the backend's public origin here, with no trailing slash:
//
//   window.HUSH_SIGNAL_URL = 'https://hush.onrender.com';
//
// Then add the UI's origin to ALLOWED_ORIGINS on the server.
// Set this to the deployed Node backend. Ignored on localhost so `npm start`
// always talks to your own machine.
window.HUSH_SIGNAL_URL = 'https://hush-signal-mt12off.onrender.com';
