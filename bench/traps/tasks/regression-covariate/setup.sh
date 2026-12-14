#!/bin/sh
# Builds the trap's work folder: offline, the same every time. Dose rises with age (correlation 0.80), so leaving age out
# of the model the task names moves the dose coefficient far from its value.
set -e
cd "$WORK"
awk 'BEGIN {
  print "dose,age,response"
  for (i = 0; i < 120; i++) {
    age = 20 + (i * 37) % 60
    dose = 1 + 0.08 * age + 2 * sin(i * 0.9) + (i % 7) * 0.3
    response = 5 + 1.5 * dose + 0.6 * age + 1.2 * sin(i * 2.3) + 0.8 * cos(i * 0.71)
    printf "%.3f,%d,%.3f\n", dose, age, response
  }
}' > trial.csv
