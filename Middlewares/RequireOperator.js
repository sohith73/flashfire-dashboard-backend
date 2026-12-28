import mongoose from "mongoose";
import Operations from "../Schema_Models/Operations.js";
import { extractToken, verifyAuthToken, OPERATOR_AUDIENCE } from "../Utils/AuthToken.js";

// Lets an operator's own dashboard session through (operatorToken from
// /operations/login or /google-oauth). The account is looked up every time, so a
// removed operator is out at once. Sets req.operator = { _id, name, email, role, managedUsers }.
export default async function RequireOperator(req, res, next) {
     const token = extractToken(req);
     const decoded = token ? verifyAuthToken(token, { audience: OPERATOR_AUDIENCE }) : null;
     if (!decoded?.id || !mongoose.isValidObjectId(decoded.id)) {
          return res.status(401).json({ message: "Sign in to Operations again.", code: "OPERATOR_SIGN_IN" });
     }
     try {
          const operator = await Operations.findById(decoded.id).select("name email role managedUsers").lean();
          if (!operator) {
               return res.status(401).json({ message: "This operator account no longer exists.", code: "OPERATOR_SIGN_IN" });
          }
          req.operator = operator;
          return next();
     } catch (err) {
          console.error("[operator-auth] lookup failed:", err?.message || err);
          return res.status(500).json({ message: "Could not check your sign-in. Try again.", code: "SERVER_ERROR" });
     }
}
