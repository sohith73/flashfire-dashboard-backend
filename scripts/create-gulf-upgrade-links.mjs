// Creates the Gulf upgrade and add-on Stripe Payment Links and writes their URLs
// into the dashboard frontend's src/data/gulfPricing.json.
//
//   node scripts/create-gulf-upgrade-links.mjs <path/to/gulfPricing.json>          (dry run)
//   node scripts/create-gulf-upgrade-links.mjs <path/to/gulfPricing.json> --create
//
// --create needs STRIPE_SECRET_KEY. Products that already have a link are skipped.
import fs from "node:fs";

const [file, flag] = process.argv.slice(2);
if (!file) throw new Error("Pass the path to gulfPricing.json");
const create = flag === "--create";
const data = JSON.parse(fs.readFileSync(file, "utf8"));

// [from, to, USD price], mirrors UPGRADES_DATA in ChoosePlan.tsx
const UPGRADES = [
  ["prime", "professional", 240], ["prime", "executive", 490],
  ["ignite", "professional", 170], ["ignite", "executive", 420],
  ["professional", "executive", 285],
];
// [apps, USD price], mirrors BOOSTERS_DATA (prime and professional share links)
const ADDONS = [
  [250, 120], [500, 200], [1000, 350],
  [250, 130], [500, 220], [1000, 380],
  [250, 110], [500, 190], [1000, 330],
];

const products = [
  ...UPGRADES.map(([from, to, usd]) => ({
    key: `UPGRADE_${from}_${to}`, usd,
    name: `Flashfire Upgrade: ${from} to ${to}`,
    metadata: { type: "upgrade", plan: to },
  })),
  ...ADDONS.map(([apps, usd]) => ({
    key: `ADDON_${apps}_${usd}`, usd,
    name: `Flashfire Add-On: +${apps} applications`,
    metadata: { type: "addon", addon: String(apps) },
  })),
];

let stripe;
if (create) {
  const { default: Stripe } = await import("stripe");
  stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
}

for (const [currency, prices] of Object.entries(data.prices)) {
  for (const p of products) {
    const key = `${currency}_${p.key}`;
    if (data.links[key]) continue;
    // The Stripe account (India) cannot charge KWD, BHD or OMR. As on the website,
    // those clients see local prices and pay through the AED link.
    if (["KWD", "BHD", "OMR"].includes(currency)) {
      if (create) {
        data.links[key] = data.links[`AED_${p.key}`];
        fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
      }
      continue;
    }
    const price = prices[p.usd];
    if (!create) { console.log(`${key}: ${currency} ${price}`); continue; }
    const link = await stripe.paymentLinks.create({
      line_items: [{
        price_data: { currency: currency.toLowerCase(), unit_amount: price * 100, product_data: { name: p.name } },
        quantity: 1,
      }],
      after_completion: { type: "redirect", redirect: { url: "https://www.flashfirejobs.com/thank-you" } },
      metadata: p.metadata,
    });
    data.links[key] = link.url;
    fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n"); // saved per link, so a rerun resumes
    console.log(`${key}: ${link.url}`);
  }
}
