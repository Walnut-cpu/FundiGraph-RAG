import json
import warnings
from pathlib import Path

import numpy as np
import pandas as pd
from sklearn.cluster import KMeans
from sklearn.feature_extraction.text import TfidfTransformer
from sklearn.metrics import (
    calinski_harabasz_score,
    davies_bouldin_score,
    silhouette_score,
)

warnings.filterwarnings("ignore")

BASE = Path(r"E:\Users\Siyani Chen\Documents\Agent")
rows_path = BASE / "hpo_with_id_rows.json"
output_path = BASE / "hpo_cluster_analysis.json"

source = json.loads(rows_path.read_text(encoding="utf-8"))
headers = source["values"][0]
df = pd.DataFrame(source["values"][1:], columns=headers)

for column in df.columns:
    df[column] = df[column].map(
        lambda value: "" if value is None else str(value).strip()
    )

# In this workbook, Forth=9 is the missing-value placeholder: disease_key
# falls back to Third on exactly those rows.
has_valid_forth = df["Forth"].ne("") & df["Forth"].ne("9")
df["Disease"] = np.where(has_valid_forth, df["Forth"], df["Third"])
df["Disease_source"] = np.where(has_valid_forth, "Forth", "Third")

pair_df = df[["Disease", "disease_id", "Physical_sign", "sign_id"]].drop_duplicates(
    ["Disease", "Physical_sign"]
)
matrix = pd.crosstab(pair_df["Disease"], pair_df["sign_id"]).astype(float)
sign_names = (
    pair_df[["sign_id", "Physical_sign"]]
    .drop_duplicates("sign_id")
    .set_index("sign_id")["Physical_sign"]
    .to_dict()
)

tfidf = TfidfTransformer(
    norm="l2", use_idf=True, smooth_idf=True, sublinear_tf=True
).fit_transform(matrix.to_numpy())

candidate_metrics = []
candidate_labels = {}
for k in range(2, 11):
    model = KMeans(
        n_clusters=k,
        random_state=42,
        n_init=20,
        max_iter=300,
    )
    labels = model.fit_predict(tfidf)
    candidate_labels[k] = labels
    sizes = np.bincount(labels)
    candidate_metrics.append(
        {
            "K": k,
            "Silhouette_cosine": float(
                silhouette_score(tfidf, labels, metric="cosine")
            ),
            "Calinski_Harabasz": float(
                calinski_harabasz_score(tfidf.toarray(), labels)
            ),
            "Davies_Bouldin": float(
                davies_bouldin_score(tfidf.toarray(), labels)
            ),
            "Min_cluster_size": int(sizes.min()),
            "Max_cluster_size": int(sizes.max()),
        }
    )

best = max(candidate_metrics, key=lambda row: row["Silhouette_cosine"])
selected_k = best["K"]
selected_labels = candidate_labels[selected_k]

cluster_by_disease = pd.Series(
    selected_labels + 1, index=matrix.index, name="Cluster_ID"
)

disease_rows = (
    df.sort_values(["Disease", "Disease_source"])
    .groupby("Disease", as_index=False)
    .first()
)
disease_summary = disease_rows[
    ["Disease", "disease_id", "Third", "Forth", "Disease_source"]
].copy()
disease_summary["Physical_Sign_Count"] = disease_summary["Disease"].map(
    matrix.sum(axis=1).astype(int)
)
disease_summary["Cluster_ID"] = disease_summary["Disease"].map(cluster_by_disease)
disease_summary = disease_summary.sort_values(
    ["Cluster_ID", "Disease"], kind="stable"
)

cluster_summary = []
for cluster_id in range(1, selected_k + 1):
    diseases = matrix.index[cluster_by_disease == cluster_id]
    submatrix = matrix.loc[diseases]
    sign_prevalence = (submatrix.sum(axis=0) / len(submatrix)).sort_values(
        ascending=False
    )
    top_signs = [
        f"{sign_names[sign_id]} ({int(submatrix[sign_id].sum())})"
        for sign_id in sign_prevalence[sign_prevalence > 0].head(5).index
    ]
    cluster_summary.append(
        {
            "Cluster_ID": cluster_id,
            "Disease_Count": int(len(diseases)),
            "Total_Physical_Signs": int(submatrix.sum(axis=1).sum()),
            "Average_Signs_per_Disease": float(submatrix.sum(axis=1).mean()),
            "Top_Physical_Signs": "; ".join(top_signs),
        }
    )

processed_headers = headers + ["Disease", "Disease_source"]
processed_rows = [
    row + [disease, source_name]
    for row, disease, source_name in zip(
        source["values"][1:],
        df["Disease"].tolist(),
        df["Disease_source"].tolist(),
    )
]

result = {
    "source_sheet": source["sheet"],
    "source_rows": int(len(df)),
    "raw_headers": headers,
    "processed_headers": processed_headers,
    "processed_rows": processed_rows,
    "valid_forth_rows": int(has_valid_forth.sum()),
    "third_fallback_rows": int((~has_valid_forth).sum()),
    "disease_count": int(matrix.shape[0]),
    "physical_sign_count": int(matrix.shape[1]),
    "disease_sign_pairs": int(len(pair_df)),
    "selected_k": int(selected_k),
    "selected_silhouette": float(best["Silhouette_cosine"]),
    "selected_calinski_harabasz": float(best["Calinski_Harabasz"]),
    "selected_davies_bouldin": float(best["Davies_Bouldin"]),
    "candidate_metrics": candidate_metrics,
    "disease_summary_headers": disease_summary.columns.tolist(),
    "disease_summary_rows": disease_summary.fillna("").astype(object).values.tolist(),
    "cluster_summary_headers": list(cluster_summary[0].keys()),
    "cluster_summary_rows": [
        [
            row["Cluster_ID"],
            row["Disease_Count"],
            row["Total_Physical_Signs"],
            row["Average_Signs_per_Disease"],
            row["Top_Physical_Signs"],
        ]
        for row in cluster_summary
    ],
}

output_path.write_text(
    json.dumps(result, ensure_ascii=False, indent=2),
    encoding="utf-8",
)
print(
    json.dumps(
        {
            "output": str(output_path),
            "disease_count": result["disease_count"],
            "physical_sign_count": result["physical_sign_count"],
            "selected_k": result["selected_k"],
            "selected_silhouette": result["selected_silhouette"],
        },
        ensure_ascii=False,
    )
)
