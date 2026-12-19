# Training and evaluation

Open the [Colab notebook](YOLO_HERIDAL_Training.ipynb) to inspect the Python code. The published copy contains the original code cells in order, with section headings added and saved outputs and account metadata removed. The recorded results are available below without running the notebook.

## Dataset

We used prepared HERIDAL tiles measuring 640 × 640 pixels. The notebook reads COCO annotations, converts person labels to YOLO format and checks the source image identifiers for overlap across the three splits.

| Split | Tiles | Annotated boxes |
| --- | ---: | ---: |
| Training | 6,547 | 5,759 |
| Validation | 904 | 906 |
| Testing | 800 | 806 |

The [HERIDAL research paper](https://doi.org/10.1007/s11263-019-01177-1) describes the source dataset. These counts refer to the prepared version used here.

## Experiments

Both runs started from the pretrained YOLO26n weights in Google Colab on a Tesla T4. The configuration files record the full settings and original Colab paths.

| Run | Epochs | Settings | Epoch metrics | Training curves |
| --- | ---: | --- | --- | --- |
| V1 | 10 | [YAML](results/yolo26n_heridal_v1/args.yaml) | [CSV](results/yolo26n_heridal_v1/results.csv) | [Plot](results/yolo26n_heridal_v1/results.png) |
| V2 | 30 | [YAML](results/yolo26n_heridal_v2/args.yaml) | [CSV](results/yolo26n_heridal_v2/results.csv) | [Plot](results/yolo26n_heridal_v2/results.png) |

- **Test set** — [all three models](results/final_comparison.csv) and [original vs. V1 with full precision](results/test_comparison.csv).
- **Validation set** — [V1 thresholds](results/threshold_analysis_v1.csv) and [V2 thresholds](results/threshold_analysis.csv). At the selected threshold of 0.20, V1 reached 80.41% precision and 86.87% recall on the validation set.
- **Exported model** — [NCNN evaluation](results/V1_NCNN_test/metrics.csv), [precision–recall curve](results/V1_NCNN_test/BoxPR_curve.png) and [confusion matrix](results/V1_NCNN_test/confusion_matrix.png). The NCNN CSV records the scores printed by the last notebook cell on the test set. That evaluation ran on a Colab CPU.

## Running the notebook

Place your own prepared archive at `MyDrive/YOLO_HERIDAL/prepared_heridal.zip`. Its top-level folders should be `train`, `valid` and `test`, each with the images and an `_annotations.coco.json` file. Use a fresh project directory or back up any existing results first. Run the code cells in order. The original installation cell requests the latest Ultralytics package. The recorded experiment used version 8.4.220.

The [V1 model files](../raspberry_pi/models/best_ncnn_model/) support inference on the Pi. Raw image data, intermediate training checkpoints and Python environments are excluded.

## Software credits

The model was exported using [Ultralytics](https://github.com/ultralytics/ultralytics). The [model metadata](../raspberry_pi/models/best_ncnn_model/metadata.yaml) identifies the model license as AGPL-3.0. The runtime uses [NCNN](https://github.com/Tencent/ncnn). The dashboard uses [Leaflet](https://leafletjs.com/) and map data from [OpenStreetMap contributors](https://www.openstreetmap.org/copyright).
