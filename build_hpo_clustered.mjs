import fs from "node:fs/promises";
import { FileBlob, SpreadsheetFile } from "@oai/artifact-tool";

const inputPath =
  "D:/Data/Graduate_Content/Ophthalmology_Papers/Artificial_intelligence/Knowledge_Graph/New_Graph/Data/HPO_with_ID.xlsx";
const analysisPath =
  "E:/Users/Siyani Chen/Documents/Agent/hpo_cluster_analysis.json";
const outputDir =
  "E:/Users/Siyani Chen/Documents/Agent/outputs/hpo_cluster_20260921";
const outputPath = `${outputDir}/HPO_with_ID_clustered.xlsx`;
const previewPath = `${outputDir}/clustering_summary.png`;

const analysis = JSON.parse(await fs.readFile(analysisPath, "utf8"));
const workbook = await SpreadsheetFile.importXlsx(
  await FileBlob.load(inputPath),
);

const headerFill = "#1F4E78";
const sectionFill = "#D9EAF7";
const bodyFont = { name: "Arial", size: 10, color: "#222222" };
const headerFont = { name: "Arial", size: 10, bold: true, color: "#FFFFFF" };

function writeMatrix(sheet, address, values) {
  if (!values.length) return;
  sheet.getRange(address).values = values;
}

function formatTable(sheet, headerAddress, bodyAddress) {
  sheet.getRange(headerAddress).format = {
    fill: headerFill,
    font: headerFont,
    horizontalAlignment: "center",
    verticalAlignment: "center",
    wrapText: true,
  };
  sheet.getRange(bodyAddress).format = {
    font: bodyFont,
    verticalAlignment: "center",
  };
  sheet.getRange(headerAddress).format.borders = {
    preset: "all",
    style: "thin",
    color: "#FFFFFF",
  };
  sheet.getRange(bodyAddress).format.borders = {
    insideHorizontal: { style: "thin", color: "#E6E6E6" },
    bottom: { style: "thin", color: "#D9D9D9" },
  };
}

const summary = workbook.worksheets.add("Summary");
summary.showGridLines = false;
summary.getRange("A1:H1").merge();
summary.getRange("A1").values = [["Fundus Disease Physical Sign Clustering"]];
summary.getRange("A1:H1").format = {
  font: { name: "Arial", size: 15, bold: true, color: "#1F1F1F" },
  verticalAlignment: "center",
};
summary.getRange("A1:H1").format.rowHeight = 28;

summary.getRange("A3:B13").values = [
  ["Item", "Result"],
  ["Source sheet", analysis.source_sheet],
  ["Source rows", analysis.source_rows],
  ["Rows using valid Forth", analysis.valid_forth_rows],
  ["Rows falling back to Third", analysis.third_fallback_rows],
  ["Unique diseases", analysis.disease_count],
  ["Unique Physical signs", analysis.physical_sign_count],
  ["Disease-Physical sign pairs", analysis.disease_sign_pairs],
  ["Method", "TF-IDF + KMeans"],
  ["Selected cluster count (K)", analysis.selected_k],
  ["Silhouette score (cosine)", analysis.selected_silhouette],
];
formatTable(summary, "A3:B3", "A4:B13");
summary.getRange("B4:B12").format.horizontalAlignment = "right";
summary.getRange("B13").format.numberFormat = "0.000";

summary.getRange("D3:I3").values = [[
  "K",
  "Silhouette",
  "Calinski-Harabasz",
  "Davies-Bouldin",
  "Min cluster",
  "Max cluster",
]];
summary.getRange("D4:I12").values = analysis.candidate_metrics.map((row) => [
  row.K,
  row.Silhouette_cosine,
  row.Calinski_Harabasz,
  row.Davies_Bouldin,
  row.Min_cluster_size,
  row.Max_cluster_size,
]);
formatTable(summary, "D3:I3", "D4:I12");
summary.getRange("E4:G12").format.numberFormat = "0.000";
summary.getRange("D4:I12").format.horizontalAlignment = "right";

summary.getRange("A16:E16").values = [[
  "Cluster",
  "Disease count",
  "Total Physical signs",
  "Average signs per disease",
  "Top Physical signs (count)",
]];
const clusterEndRow = 16 + analysis.cluster_summary_rows.length;
summary.getRange(`A17:E${clusterEndRow}`).values =
  analysis.cluster_summary_rows;
formatTable(summary, "A16:E16", `A17:E${clusterEndRow}`);
summary.getRange(`B17:D${clusterEndRow}`).format.horizontalAlignment = "right";
summary.getRange(`D17:D${clusterEndRow}`).format.numberFormat = "0.00";
summary.getRange(`E17:E${clusterEndRow}`).format.wrapText = true;
const noteStartRow = clusterEndRow + 2;
const noteEndRow = noteStartRow + 2;
summary.getRange(`A${noteStartRow}:H${noteEndRow}`).merge(true);
summary.getRange(`A${noteStartRow}`).values = [[
  "Rule: Forth=9 is treated as the missing Forth placeholder because disease_key falls back to Third on those rows. "
  + "Valid Forth and Third are kept as independent disease names. "
  + "Clustering is exploratory; the low silhouette score indicates weak separation in the sparse source data.",
]];
summary.getRange(`A${noteStartRow}:H${noteEndRow}`).format = {
  font: { name: "Arial", size: 10, italic: true, color: "#555555" },
  fill: "#F7F7F7",
  wrapText: true,
  verticalAlignment: "top",
};
summary.getRange(`A3:I${clusterEndRow}`).format.borders = {
  bottom: { style: "thin", color: "#D9D9D9" },
};
summary.getRange(`A1:I${noteEndRow}`).format.font.name = "Arial";
summary.getRange("A:A").format.columnWidth = 30;
summary.getRange("B:B").format.columnWidth = 22;
summary.getRange("C:C").format.columnWidth = 20;
summary.getRange("D:D").format.columnWidth = 14;
summary.getRange("E:E").format.columnWidth = 55;
summary.getRange("F:G").format.columnWidth = 18;
summary.getRange("H:I").format.columnWidth = 14;
summary.getRange(`A16:E${clusterEndRow}`).format.rowHeight = 36;
summary.getRange(`A${noteStartRow}:H${noteEndRow}`).format.rowHeight = 28;

const processed = workbook.worksheets.add("Processed_Data");
processed.showGridLines = false;
const processedValues = [analysis.processed_headers, ...analysis.processed_rows];
processed
  .getRangeByIndexes(0, 0, processedValues.length, processedValues[0].length)
  .values = processedValues;
formatTable(
  processed,
  `A1:${String.fromCharCode(64 + processedValues[0].length)}1`,
  `A2:${String.fromCharCode(64 + processedValues[0].length)}${processedValues.length}`,
);
processed.freezePanes.freezeRows(1);
processed.getRange("A:G").format.columnWidth = 24;
processed.getRange("D:D").format.columnWidth = 42;
processed.getRange("H:H").format.columnWidth = 32;
processed.getRange("I:I").format.columnWidth = 16;

const clusters = workbook.worksheets.add("Disease_Cluster");
clusters.showGridLines = false;
const clusterValues = [
  analysis.disease_summary_headers,
  ...analysis.disease_summary_rows,
];
clusters
  .getRangeByIndexes(0, 0, clusterValues.length, clusterValues[0].length)
  .values = clusterValues;
formatTable(
  clusters,
  "A1:G1",
  `A2:G${clusterValues.length}`,
);
clusters.freezePanes.freezeRows(1);
clusters.getRange("A:A").format.columnWidth = 42;
clusters.getRange("B:B").format.columnWidth = 14;
clusters.getRange("C:D").format.columnWidth = 34;
clusters.getRange("E:E").format.columnWidth = 16;
clusters.getRange("F:G").format.columnWidth = 18;
clusters.getRange("B:B").format.horizontalAlignment = "center";
clusters.getRange("F:G").format.horizontalAlignment = "right";

const clusterSummary = workbook.worksheets.add("Cluster_Summary");
clusterSummary.showGridLines = false;
const clusterSummaryValues = [
  analysis.cluster_summary_headers,
  ...analysis.cluster_summary_rows,
];
clusterSummary
  .getRangeByIndexes(
    0,
    0,
    clusterSummaryValues.length,
    clusterSummaryValues[0].length,
  )
  .values = clusterSummaryValues;
formatTable(
  clusterSummary,
  "A1:E1",
  `A2:E${clusterSummaryValues.length}`,
);
clusterSummary.getRange("A:A").format.columnWidth = 12;
clusterSummary.getRange("B:C").format.columnWidth = 20;
clusterSummary.getRange("D:D").format.columnWidth = 24;
clusterSummary.getRange("E:E").format.columnWidth = 90;
clusterSummary.getRange("D2:D9").format.numberFormat = "0.00";
clusterSummary.getRange("E2:E9").format.wrapText = true;
clusterSummary.getRange("A2:D9").format.horizontalAlignment = "right";

await fs.mkdir(outputDir, { recursive: true });
workbook.recalculate();

const check = await workbook.inspect({
  kind: "table",
  sheetId: "Summary",
  range: "A1:I28",
  include: "values,formulas",
  tableMaxRows: 28,
  tableMaxCols: 9,
  maxChars: 12000,
});
await fs.writeFile(`${outputDir}/summary_inspect.ndjson`, check.ndjson);

const preview = await workbook.render({
  sheetName: "Summary",
  range: `A1:I${noteEndRow}`,
  scale: 1,
  format: "png",
});
await fs.writeFile(previewPath, new Uint8Array(await preview.arrayBuffer()));

const output = await SpreadsheetFile.exportXlsx(workbook);
await output.save(outputPath);
console.log(JSON.stringify({ outputPath, previewPath }));
