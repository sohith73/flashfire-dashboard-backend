import mongoose from "mongoose";

// Operations > Auto fill > Activity log. One row per thing that happened to one
// client's autofill:
//   fill     the Auto Apply extension filled a page: how many fields, which it missed
//   learned  it learned answers from a form
//   edited   someone set, changed or deleted an answer
//
// The time of a row is the time in its _id. Written only through recordActivity
// (Utils/autofillActivity.js), which also removes old rows. There is no TTL index
// on purpose: a client's last logs stay until newer ones arrive.
const AutofillActivitySchema = new mongoose.Schema(
  {
    clientEmail: { type: String, required: true },
    type: { type: String, enum: ["fill", "learned", "edited"], required: true },
    by: { type: String, default: "" }, // operator
    board: { type: String, default: "" },
    url: { type: String, default: "" },
    jobTitle: { type: String, default: "" },
    company: { type: String, default: "" },
    version: { type: String, default: "" }, // extension version
    filled: { type: Number, default: 0 },
    error: { type: String, default: "" },
    missed: { type: [{ _id: false, label: String, required: Boolean, inProfile: Boolean, file: Boolean }], default: undefined },
    // Learned or edited answers; `total` counts them when the list was cut.
    changes: { type: [{ _id: false, question: String, answer: String, was: String, board: String, source: String, removed: Boolean }], default: undefined },
    total: { type: Number, default: 0 },
  },
  { collection: "autofillactivities", versionKey: false }
);

AutofillActivitySchema.index({ clientEmail: 1, _id: -1 });

export const AutofillActivity = mongoose.model("AutofillActivity", AutofillActivitySchema);
