// lib/services/jwtService.js
import jwt from 'jsonwebtoken';

function accessSecret()  { return process.env.JWT_ACCESS_SECRET  || 'fallback_access_secret_change_in_production'; }
function refreshSecret() { return process.env.JWT_REFRESH_SECRET || 'fallback_refresh_secret_change_in_production'; }
function accessExpiry()  { return process.env.JWT_ACCESS_EXPIRY  || '15m'; }
function refreshExpiry() { return process.env.JWT_REFRESH_EXPIRY || '7d'; }

export const generateAccessToken  = (payload) => jwt.sign(payload, accessSecret(),  { expiresIn: accessExpiry()  });
export const generateRefreshToken = (payload) => jwt.sign(payload, refreshSecret(), { expiresIn: refreshExpiry() });
export const verifyAccessToken    = (token)   => jwt.verify(token, accessSecret());
export const verifyRefreshToken   = (token)   => jwt.verify(token, refreshSecret());
