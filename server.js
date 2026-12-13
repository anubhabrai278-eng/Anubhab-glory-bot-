const express = require('express');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(__dirname, { index: false }));

// ---------- Pages ----------
const page = (file) => (req, res) =>
  res.sendFile(path.join(__dirname, file));

app.get('/', page('index.html'));
app.get('/login', page('login.html'));
app.get('/admin', page('admin.html'));
app.get('/dashboard', page('dashboard.html'));

app.get('/health', (req, res) => res.send('OK'));

// ---------- Python auto install ----------
function installPythonDeps() {
  console.log('Python packages install gardai...');
  const r = spawnSync(
    'python3',
    ['-m', 'pip', 'install', '--break-system-packages', '-r', 'requirements.txt'],
    { stdio: 'inherit' }
  );
  if (r.status !== 0) {
    console.log('Retry without --break-system-packages');
    spawnSync('python3', ['-m', 'pip', 'install', '-r', 'requirements.txt'], {
      stdio: 'inherit',
    });
  }
}

// ---------- Python bot run ----------
function startPython() {
  const py = spawn('python3', ['main.py'], { cwd: __dirname });
  py.stdout.on('data', (d) => console.log('[PY]', d.toString().trim()));
  py.stderr.on('data', (d) => console.error('[PY-ERR]', d.toString().trim()));
  py.on('close', (code) => {
    console.log('Python band bhayo, code:', code, '- 5s ma restart');
    setTimeout(startPython, 5000);
  });
}

app.listen(PORT, () => {
  console.log('Server chalyo port', PORT);
  installPythonDeps();
  startPython();
});
