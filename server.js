const express = require('express'), path = require('path');
const app = express();
app.set('trust proxy', 1);
process.on('unhandledRejection', e => console.error('[unhandled]', e));
app.get('/healthz', (q, s) => s.send('ok'));
require('./payments')(app);   // mount BEFORE any other body parser
// ...your existing routes (/api/teams, /api/user/start_guild, ...) go here...
app.use(express.static(path.join(__dirname, 'public')));
app.get('/dashboard', (q, s) => s.sendFile(path.join(__dirname, 'public/dashboard.html')));
app.listen(process.env.PORT || 3000);
