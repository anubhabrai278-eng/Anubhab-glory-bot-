const express = require('express'), path = require('path');
const app = express();
app.set('trust proxy', 1);
process.on('unhandledRejection', e => console.error('[unhandled]', e));
// CORS: lets the HTML pages talk to this server from another host. Add extra hosts with ALLOWED_ORIGINS (comma list).
const ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').map(x => x.trim()).filter(Boolean);
app.use((q, s, next) => {
  const o = q.headers.origin;
  if (o && (ORIGINS.includes(o) || ORIGINS.includes('*'))) {
    s.set({ 'Access-Control-Allow-Origin': o, 'Access-Control-Allow-Credentials': 'true', 'Vary': 'Origin',
      'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' });
    if (q.method === 'OPTIONS') return s.sendStatus(204);
  }
  next();
});
app.get('/healthz', (q, s) => s.send('ok'));
require('./payments')(app);   // mount BEFORE any other body parser
// ...your existing routes (/api/teams, /api/user/start_guild, ...) go here...
app.use(express.static(path.join(__dirname, 'public')));
app.get('/dashboard', (q, s) => s.sendFile(path.join(__dirname, 'public/dashboard.html')));
app.listen(process.env.PORT || 3000);
