// Vercel Function: GET /api/turn-credentials
// Returns short-lived TURN credentials in the standard iceServers format.

const { handleTurnCredentialsRequest } = require("../lib/turn");

module.exports = (req, res) => handleTurnCredentialsRequest(req, res);
