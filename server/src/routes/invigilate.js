// Public invigilator page API. No account: the 64-hex token in the emailed link
// is the credential, stored hashed and usable once. Shows the student's name and
// course only, never their email or score.
const express = require('express');
const finals = require('../services/course/finals');
const { HttpError } = require('../services/course/attempts');

const router = express.Router();

function fail(res, err, what) {
  if (err instanceof HttpError) return res.status(err.status).json(err.body);
  console.error(`invigilate ${what} failed:`, err.message);
  return res.status(500).json({ error: `Could not ${what}` });
}

router.get('/:token', async (req, res) => {
  try {
    res.json(await finals.getInvigilation(req.params.token));
  } catch (err) {
    fail(res, err, 'load the exam');
  }
});

router.post('/:token/attestation', async (req, res) => {
  try {
    res.json(await finals.attest(req.params.token, req.body || {}));
  } catch (err) {
    fail(res, err, 'save the attestation');
  }
});

module.exports = router;
