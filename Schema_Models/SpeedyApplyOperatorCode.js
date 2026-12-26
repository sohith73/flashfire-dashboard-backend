import mongoose from "mongoose";

// One 6-digit operator code (see Utils/speedyApplyOperator.js). Made and deleted
// on the admin panel (Session Management > Auto Fill Extension). Shown there in
// full, like the 5-digit scraper codes, so it is stored as typed. On its own it
// opens nothing: sign-in needs the client's password first.
//
// Deleting is a soft delete: the row keeps the code reserved, so it is never
// issued again to a different person.
const SpeedyApplyOperatorCodeSchema = new mongoose.Schema(
  {
    code: { type: String, required: true, unique: true, match: /^\d{6}$/ },
    email: { type: String, required: true, lowercase: true, trim: true }, // who is applying
    isActive: { type: Boolean, default: true },
    createdBy: { type: String, default: "" },
    lastUsedAt: { type: Date, default: null }, // last extension sign-in
    deactivatedAt: { type: Date, default: null },
  },
  { collection: "speedyapplyoperatorcodes", timestamps: true }
);

// One working code per person.
SpeedyApplyOperatorCodeSchema.index({ email: 1 }, { unique: true, partialFilterExpression: { isActive: true } });

export const SpeedyApplyOperatorCode = mongoose.model("SpeedyApplyOperatorCode", SpeedyApplyOperatorCodeSchema);
