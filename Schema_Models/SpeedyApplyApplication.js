import mongoose from "mongoose";

// Who applied to what: one row per application logged by the FlashFire Auto
// Apply extension, credited to the operator. Written from the tracker sync
// (Controllers/Extensions/speedyApplyProfile.js) once per tracker entry and
// never changed after, so a later sync by someone else cannot take the credit.
const SpeedyApplyApplicationSchema = new mongoose.Schema(
  {
    clientEmail: { type: String, required: true },
    entryId: { type: String, required: true }, // tracker entry id made by the extension
    operatorEmail: { type: String, required: true },
    company: { type: String, default: "" },
    jobTitle: { type: String, default: "" },
    url: { type: String, default: "" },
    portal: { type: String, default: "" },
    source: { type: String, enum: ["autofill", "manual"], default: "autofill" }, // success page seen, or "Log" pressed
    appliedAt: { type: Date, required: true },
  },
  { collection: "speedyapplyapplications", timestamps: true }
);

SpeedyApplyApplicationSchema.index({ clientEmail: 1, entryId: 1 }, { unique: true });
SpeedyApplyApplicationSchema.index({ operatorEmail: 1, _id: -1 });

export const SpeedyApplyApplication = mongoose.model("SpeedyApplyApplication", SpeedyApplyApplicationSchema);
