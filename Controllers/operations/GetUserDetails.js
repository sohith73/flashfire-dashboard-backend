import mongoose from "mongoose";
import { UserModel } from "../../Schema_Models/UserModel.js";
import { ProfileModel } from "../../Schema_Models/ProfileModel.js";
import { signAuthToken, normalizeEmail, OPERATOR_VIEW, OPERATOR_VIEW_EXPIRY } from "../../Utils/AuthToken.js";

// POST /operations/getUserDetails { id, email? }   (RequireOperator)
//
// Opens a client's dashboard for an operator. The client must be assigned to that
// operator, and the session is made for the account behind `id`, never for an email
// in the request.
export default async function GetUserDetails(req, res) {
     const { id, email: claimedEmail } = req.body || {};
     if (!id || !mongoose.isValidObjectId(id)) {
          return res.status(400).json({ message: "Choose a client to open.", code: "INVALID_CLIENT" });
     }

     try {
          if (!(req.operator.managedUsers || []).some((clientId) => String(clientId) === String(id))) {
               return res.status(403).json({ message: "This client is not assigned to you.", code: "NOT_YOUR_CLIENT" });
          }
          const client = await UserModel.findById(id);
          if (!client) {
               return res.status(404).json({ message: "This client account no longer exists.", code: "CLIENT_NOT_FOUND" });
          }
          const email = client.email;
          if (claimedEmail && normalizeEmail(claimedEmail) !== normalizeEmail(email)) {
               return res.status(403).json({ message: "The client and the email do not match.", code: "EMAIL_MISMATCH" });
          }

          let profileLookUp = await ProfileModel.findOne({ email });
          const hasProfile = profileLookUp && profileLookUp.email && profileLookUp.email.length > 0;

          // Generate JWT token for the client user
          const token = signAuthToken(
               {
                    email: email,
                    id: client._id,
                    role: 'User', // Client users have 'User' role
                    // Marks a client session an operator opened, and which one.
                    // Operator-only features (the SpeedyApply access code, Auto
                    // fill) check for it, and RefreshToken carries it forward.
                    via: OPERATOR_VIEW,
                    operator: req.operator.email
               },
               { expiresIn: OPERATOR_VIEW_EXPIRY }
          );

          return res.status(200).json({
               message: 'User data loaded  Sucess..!',
               token: token, // Add the JWT token
               userDetails: {
                    name: client.name,
                    email,
                    planType: client.planType,
                    userType: client.userType,
                    planLimit: client.planLimit,
                    resumeLink: client.resumeLink,
                    coverLetters: client.coverLetters,
                    // optimizedResumes intentionally omitted for performance; fetch lazily via dedicated endpoint
                    transcript: client.transcript,
                    portfolioLinks: client.portfolioLinks || [],
               },
               userProfile: hasProfile ? profileLookUp : null,
               hasProfile: hasProfile
          });

     } catch (error) {
          console.error("[operations] open client failed:", error?.message || error);
          res.status(500).json({ message: "Internal server error while fetching user details of Operations team" });
     }
}
