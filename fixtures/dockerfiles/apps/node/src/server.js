import express from 'express';
import morgan from 'morgan';
import * as notes from './notes.js';

const app = express();
app.use(express.json());
app.use(morgan('combined'));

app.get('/healthz', (req, res) => {
  res.json({ ok: true });
});

app.get('/notes', (req, res) => {
  res.json(notes.list());
});

app.post('/notes', (req, res) => {
  const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
  if (!text) {
    res.status(400).json({ error: 'text is required' });
    return;
  }
  res.status(201).json(notes.add(text));
});

app.delete('/notes/:id', (req, res) => {
  if (!notes.remove(Number(req.params.id))) {
    res.status(404).end();
    return;
  }
  res.status(204).end();
});

const port = Number(process.env.PORT) || 3000;
app.listen(port, () => {
  console.log(`notes-api listening on ${port}`);
});
