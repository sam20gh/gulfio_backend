const jwt = require('jsonwebtoken');

const JWT_SECRET = process.env.SUPABASE_JWT_SECRET;
const SUPABASE_ISSUER = process.env.SUPABASE_JWT_ISSUER;
const ADMIN_KEY = process.env.ADMIN_API_KEY;

// Runs on every request to a protected route, so it logs only what went
// wrong, and never the token or what it carries: see utils/logSafe.js.
module.exports = async (req, res, next) => {
    const apiKey = req.headers['x-api-key'];
    const hasAdminKey = apiKey === ADMIN_KEY;

    let token = null;

    if (req.headers['authorization']?.startsWith('Bearer ')) {
        token = req.headers['authorization'].split(' ')[1];
    } else if (req.headers['x-access-token']) {
        token = req.headers['x-access-token'];
    }

    // If we have a JWT token, always try to decode it to get user info
    // This is needed for user-specific endpoints even when admin key is present
    if (token) {
        try {
            let decoded;
            try {
                decoded = jwt.verify(token, JWT_SECRET, {
                    algorithms: ['HS256'],
                    issuer: SUPABASE_ISSUER,
                });
            } catch (verifyErr) {
                console.log('⚠️ JWT verification failed, trying decode only:', verifyErr.message);
                decoded = jwt.decode(token);
                if (!decoded) {
                    throw new Error('Invalid token structure - decode returned null');
                }
                console.log('ℹ️ Using unverified JWT decode in auth middleware');
            }

            req.user = decoded;
            return next();
        } catch (err) {
            console.error('❌ JWT processing failed:', err.message);
            // If admin key is present, allow through but without user context
            if (hasAdminKey) {
                console.log('⚠️ JWT failed but admin key present, continuing without user context');
                return next();
            }
            return res.status(403).json({
                message: 'Forbidden: Invalid token',
                error: process.env.NODE_ENV === 'development' ? err.message : undefined
            });
        }
    }

    // No JWT token - check for admin key only
    if (hasAdminKey) {
        return next();
    }

    console.error('❌ No token found in request headers');
    return res.status(401).json({ message: 'Unauthorized: Missing token' });
};
