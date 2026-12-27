const express = require('express');
const { fieldNames } = require('../utils/logSafe');
const router = express.Router();
const auth = require('../middleware/auth');

// Debug endpoint to test JWT authentication
router.get('/auth-test', auth, (req, res) => {
    console.log('🔍 DEBUG: Auth test endpoint reached');
    // Never log the token's contents or the request headers here: the headers
    // carry the sign-in token and the admin key in full.
    console.log('🔍 DEBUG: token fields:', fieldNames(req.user));

    res.json({
        message: 'Authentication successful',
        user: req.user,
        headers: {
            authorization: req.headers.authorization ? 'present' : 'missing',
            'x-access-token': req.headers['x-access-token'] ? 'present' : 'missing'
        }
    });
});

module.exports = router;
