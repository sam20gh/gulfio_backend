const User = require('../models/User')
const { userRef, fieldNames } = require('../utils/logSafe');

// Runs on every signed-in request. It logs only what went wrong or what is
// rare (a new account), and never the token's contents: see utils/logSafe.js.
module.exports = async (req, res, next) => {
    try {
        if (!req.user) {
            console.error('❌ ensureMongoUser: No req.user found');
            return res.status(400).json({ message: 'Invalid user data in token - no user object' });
        }

        // Try different possible user ID fields from Supabase JWT
        const supabase_id = req.user.sub || req.user.user_id || req.user.id;

        if (!supabase_id) {
            console.error('❌ ensureMongoUser: No user ID found in any expected field (sub, user_id, id); token fields:', fieldNames(req.user));
            return res.status(400).json({ message: 'Invalid user data in token - no user ID found' });
        }

        let user = await User.findOne({ supabase_id }).lean(); // Use .lean() for plain JS object with all fields

        if (!user) {
            const { email, name, picture } = req.user;

            const userData = {
                supabase_id,
                email: email || '',
                name: name || '',
                avatar_url: picture || '',
            };

            const newUser = await User.create(userData);
            user = await User.findById(newUser._id).lean(); // Get the created user as plain object
            console.log(`✅ ensureMongoUser: account record created for ${userRef(supabase_id)}`, {
                email: userData.email ? 'provided' : 'empty',
                name: userData.name ? 'provided' : 'empty',
                avatar_url: userData.avatar_url ? 'provided' : 'empty',
            });
        }

        req.mongoUser = user; // attach it for downstream handlers
        next();
    } catch (err) {
        const supabase_id = req.user && (req.user.sub || req.user.user_id || req.user.id);
        console.error(`🔥 ensureMongoUser error for ${userRef(supabase_id)}:`, {
            message: err.message,
            name: err.name,
            code: err.code,
            invalidFields: err.errors ? Object.keys(err.errors).join(',') : undefined,
            tokenFields: fieldNames(req.user),
        });
        console.error('   - Stack trace:', err.stack);

        res.status(500).json({
            message: 'Error checking/creating user',
            error: process.env.NODE_ENV === 'development' ? err.message : undefined
        });
    }
}
