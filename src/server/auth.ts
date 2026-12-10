import { SignJWT, jwtVerify } from "jose";

const ISSUER = "collab-backend";
const AUDIENCE = "collab-ws";

export interface Principal { sub: string; name: string; exp: number }

const key = (secret: string) => new TextEncoder().encode(secret);

export async function signToken(secret: string, sub: string, name: string, ttlSeconds = 3600): Promise<string> {
  return new SignJWT({ name })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(sub)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(Math.floor(Date.now() / 1000) + ttlSeconds)
    .sign(key(secret));
}

// Throws on a bad signature, wrong alg/issuer/audience or an expired token.
export async function verifyToken(secret: string, token: string): Promise<Principal> {
  const { payload } = await jwtVerify(token, key(secret), {
    algorithms: ["HS256"],
    issuer: ISSUER,
    audience: AUDIENCE,
  });
  if (typeof payload.sub !== "string" || typeof payload.exp !== "number") throw new Error("claims");
  return { sub: payload.sub, name: typeof payload.name === "string" ? payload.name : payload.sub, exp: payload.exp };
}
