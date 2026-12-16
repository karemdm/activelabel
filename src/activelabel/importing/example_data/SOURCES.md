# Images of the example project

40 photos of four breeds (pug, siamese, samoyed, sphynx), 10 each, from the Oxford-IIIT Pet Dataset
(O. M. Parkhi, A. Vedaldi, A. Zisserman, C. V. Jawahar, "Cats and Dogs", CVPR 2012).

- Source: https://www.robots.ox.ac.uk/~vgg/data/pets/ (read through the Hugging Face copy `timm/oxford-iiit-pet`,
  train split, the first 10 images of each breed in the dataset order).
- Licence: Creative Commons Attribution-ShareAlike 4.0 (CC BY-SA 4.0), https://creativecommons.org/licenses/by-sa/4.0/.
  These resized copies stay under the same licence; the breed names are the labels of the dataset.
- Changes: each image is resized to at most 256 px on its long side and saved as JPEG (quality 80).
- The first 6 images of each breed (24 of 40) come already labelled (`manifest.json`, `labelled`); the rest have no label.
