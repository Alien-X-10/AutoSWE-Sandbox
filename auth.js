
import crypto from 'node:crypto';
import express from 'express';
import bcrypt from 'bcrypt';
import { pool } from './db.js';

const router = express.Router();

const GUEST_EMAIL_DOMAIN = '@demo.local';
const GUEST_DISPLAY_NAME = 'Guest Engineer';

export const SESSION_COOKIE_OPTIONS = {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
};

export function clearSessionCookie(res) {
    res.clearCookie('connect.sid', SESSION_COOKIE_OPTIONS);
}

export function destroyStaleSession(
    req,
    res,
    message = 'Your session expired. Please sign in again.'
) {
    const sendUnauthorized = () => {
        clearSessionCookie(res);
        return res.status(401).json({ error: message });
    };

    if (typeof req.session?.destroy === 'function') {
        req.session.destroy((destroyError) => {
            if (destroyError) {
                console.error('Stale session destroy error:', destroyError.message);
            }
            return sendUnauthorized();
        });
    } else {
        return sendUnauthorized();
    }
}

function isGuestEmail(email) {
    return typeof email === 'string' && email.toLowerCase().endsWith(GUEST_EMAIL_DOMAIN);
}

// Lightweight in-memory IP rate limiter (avoids adding an extra npm dependency)
function createRateLimiter({ bucket, windowMs, max }) {
    const hits = new Map();
    const pruneTimer = setInterval(() => {
        const now = Date.now();
        for (const [key, entry] of hits) {
            if (entry.resetAt <= now) hits.delete(key);
        }
    }, Math.min(windowMs, 5 * 60 * 1000));
    pruneTimer.unref?.();

    return (req, res, next) => {
        const ip = req.ip || req.socket?.remoteAddress || 'unknown';
        const key = `${bucket}:${ip}`;
        const now = Date.now();
        let entry = hits.get(key);

        if (!entry || entry.resetAt <= now) {
            entry = { count: 0, resetAt: now + windowMs };
            hits.set(key, entry);
        }

        entry.count += 1;
        if (entry.count > max) {
            const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
            res.setHeader('Retry-After', String(retryAfterSec));
            return res.status(429).json({
                error: 'Too many requests. Please try again later.',
            });
        }

        return next();
    };
}

const registerLimiter = createRateLimiter({
    bucket: 'register',
    windowMs: 15 * 60 * 1000,
    max: 10,
});
const loginLimiter = createRateLimiter({
    bucket: 'login',
    windowMs: 15 * 60 * 1000,
    max: 20,
});
const guestLimiter = createRateLimiter({
    bucket: 'guest',
    windowMs: 15 * 60 * 1000,
    max: 20,
});

export async function cleanupOldGuestUsers() {
    try {
        const result = await pool.query(
            `DELETE FROM users
             WHERE email LIKE 'guest_%@demo.local'
               AND created_at < NOW() - INTERVAL '24 hours'
             RETURNING id`
        );
        if (result.rowCount > 0) {
            const deletedIds = result.rows.map((row) => String(row.id));
            const sessionResult = await pool.query(
                `DELETE FROM user_sessions
                 WHERE sess->>'userId' = ANY($1::text[])`,
                [deletedIds]
            );
            console.log(
                `[Guest Cleanup] Removed ${result.rowCount} expired guest account(s) and ${sessionResult.rowCount} session(s).`
            );
        }
    } catch (error) {
        console.error('[Guest Cleanup] Failed:', error.message);
    }
}

let guestCleanupTimer = null;
export function startGuestCleanupJob() {
    if (guestCleanupTimer) return;
    cleanupOldGuestUsers();
    guestCleanupTimer = setInterval(cleanupOldGuestUsers, 60 * 60 * 1000);
    guestCleanupTimer.unref?.();
}

// Register a new user
router.post('/register', registerLimiter, async (req, res) => {
    try {
        const { name, identifier, password } = req.body;

        if (!name?.trim() || !identifier?.trim() || !password) {
            return res.status(400).json({
                error: 'Name, email, and password are required.',
            });
        }

        const email = identifier.trim().toLowerCase();

        if (isGuestEmail(email)) {
            return res.status(400).json({
                error: 'This email domain is reserved for guest demo sessions.',
            });
        }

        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            return res.status(400).json({
                error: 'Please enter a valid email address.',
            });
        }

        if (password.length < 8) {
            return res.status(400).json({
                error: 'Password must be at least 8 characters long.',
            });
        }

        const existingUser = await pool.query(
            'SELECT id FROM users WHERE email = $1',
            [email]
        );

        if (existingUser.rowCount > 0) {
            return res.status(409).json({
                error: 'An account with this email already exists.',
            });
        }

        const passwordHash = await bcrypt.hash(password, 12);

        const result = await pool.query(
            `INSERT INTO users (name, email, password_hash)
             VALUES ($1, $2, $3)
             RETURNING id, name, email, created_at`,
            [name.trim(), email, passwordHash]
        );

        return res.status(201).json({
            message: 'Account created successfully. Please sign in.',
            user: result.rows[0],
        });
    } catch (error) {
        console.error('Registration error:', error.message);
        return res.status(500).json({
            error: 'Unable to create account right now.',
        });
    }
});

// Log in an existing user
router.post('/login', loginLimiter, async (req, res) => {
    try {
        const { identifier, password } = req.body;

        if (!identifier?.trim() || !password) {
            return res.status(400).json({
                error: 'Email and password are required.',
            });
        }

        const email = identifier.trim().toLowerCase();

        if (isGuestEmail(email)) {
            return res.status(401).json({
                error: 'Invalid email or password.',
            });
        }

        const result = await pool.query(
            `SELECT id, name, email, password_hash
             FROM users
             WHERE email = $1`,
            [email]
        );

        const user = result.rows[0];

        if (!user || !(await bcrypt.compare(password, user.password_hash))) {
            return res.status(401).json({
                error: 'Invalid email or password.',
            });
        }

        const respondWithSession = () => {
            req.session.userId = user.id;
            req.session.save((error) => {
                if (error) {
                    console.error('Session save error:', error.message);

                    return res.status(500).json({
                        error: 'Unable to establish a session.',
                    });
                }

                return res.status(200).json({
                    message: 'Login successful.',
                    user: {
                        id: user.id,
                        name: user.name,
                        email: user.email,
                        isGuest: isGuestEmail(user.email),
                    },
                });
            });
        };

        if (typeof req.session?.regenerate === 'function') {
            req.session.regenerate((regenError) => {
                if (regenError) {
                    console.error('Login session regenerate error:', regenError.message);
                    return res.status(500).json({
                        error: 'Unable to establish a session.',
                    });
                }
                respondWithSession();
            });
        } else {
            respondWithSession();
        }
    } catch (error) {
        console.error('Login error:', error.message);
        return res.status(500).json({
            error: 'Unable to sign in right now.',
        });
    }
});


// Create an isolated guest demo account and establish a real session
router.post('/guest', guestLimiter, async (req, res) => {
    let createdGuestId = null;

    try {
        const guestId = crypto.randomBytes(12).toString('hex');
        const email = `guest_${guestId}${GUEST_EMAIL_DOMAIN}`;
        const randomPassword = crypto.randomBytes(32).toString('hex');
        const passwordHash = await bcrypt.hash(randomPassword, 10);

        const result = await pool.query(
            `INSERT INTO users (name, email, password_hash)
             VALUES ($1, $2, $3)
             RETURNING id, name, email`,
            [GUEST_DISPLAY_NAME, email, passwordHash]
        );

        const guestUser = result.rows[0];
        createdGuestId = guestUser.id;

        const cleanupOrphanGuest = async () => {
            if (!createdGuestId) return;
            try {
                await pool.query('DELETE FROM users WHERE id = $1', [createdGuestId]);
            } catch (cleanupError) {
                console.error('Guest cleanup error:', cleanupError.message);
            }
        };

        const saveGuestSession = () => {
            req.session.userId = guestUser.id;
            req.session.save(async (saveError) => {
                if (saveError) {
                    console.error('Guest session save error:', saveError.message);
                    await cleanupOrphanGuest();
                    return res.status(500).json({
                        error: 'Unable to establish a guest session.',
                    });
                }

                return res.status(201).json({
                    message: 'Guest demo session started.',
                    user: {
                        id: guestUser.id,
                        name: guestUser.name,
                        email: guestUser.email,
                        isGuest: true,
                    },
                });
            });
        };

        if (typeof req.session?.regenerate === 'function') {
            req.session.regenerate(async (regenError) => {
                if (regenError) {
                    console.error('Guest session regenerate error:', regenError.message);
                    await cleanupOrphanGuest();
                    return res.status(500).json({
                        error: 'Unable to establish a guest session.',
                    });
                }
                saveGuestSession();
            });
        } else {
            saveGuestSession();
        }
    } catch (error) {
        console.error('Guest auth error:', error.message);
        if (createdGuestId) {
            try {
                await pool.query('DELETE FROM users WHERE id = $1', [createdGuestId]);
            } catch (cleanupError) {
                console.error('Guest cleanup error:', cleanupError.message);
            }
        }
        return res.status(500).json({
            error: 'Unable to start guest demo right now.',
        });
    }
});

// Get the currently authenticated user
router.get('/me', async (req, res) => {
    if (!req.session?.userId) {
        return res.status(401).json({
            error: 'Not authenticated.',
        });
    }

    try {
        const result = await pool.query(
            'SELECT id, name, email FROM users WHERE id = $1',
            [req.session.userId]
        );

        if (result.rowCount === 0) {
            return destroyStaleSession(req, res, 'Your session expired. Please sign in again.');
        }

        const user = result.rows[0];

        return res.status(200).json({
            user: {
                id: user.id,
                name: user.name,
                email: user.email,
                isGuest: isGuestEmail(user.email),
            },
        });
    } catch (error) {
        console.error('Current user lookup error:', error.message);

        return res.status(500).json({
            error: 'Unable to retrieve the current user.',
        });
    }
});

// Log out the current user
router.post('/logout', (req, res) => {
    req.session.destroy((error) => {
        if (error) {
            console.error('Logout error:', error.message);

            return res.status(500).json({
                error: 'Unable to log out right now.',
            });
        }

        clearSessionCookie(res);

        return res.status(200).json({
            message: 'Logged out successfully.',
        });
    });
});

export default router;
