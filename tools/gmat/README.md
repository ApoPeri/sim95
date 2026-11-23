# GMAT cross-check

Compares sim95's numerical propagator with [NASA GMAT](https://software.nasa.gov/software/GSC-17177-1). No GMAT code is used in sim95. GMAT is only the external reference.

```bash
node tools/gmat/validate.ts write /tmp/sim95-gmat     # one .script per case
# Open each .script in GMAT and run it; it writes <case>.txt beside the script.
node tools/gmat/validate.ts compare /tmp/sim95-gmat   # max / RMS / final R-I-C differences
```

Cases (1 day, starting at the J2000 epoch, 2000-01-01 12:00:00 UTC):

| Case | Forces |
| --- | --- |
| `leo-gravity20` | EGM96 20×20 only |
| `leo-full-nodrag` | 20×20, Sun, Moon, SRP |
| `geo-full-nodrag` | 20×20, Sun, Moon, SRP at GEO |

Drag is off because GMAT has no Harris-Priester model; drag is covered by the unit tests.

Expected differences come from deliberate model simplifications, not integration error. sim95 uses a uniform Earth-rotation angle (no precession, nutation, polar motion or UT1), low-precision analytic Sun and Moon positions instead of DE ephemerides, and UTC in place of TT/TDB. Starting at J2000 keeps the frame differences smallest. Expect metres to tens of metres after a day in LEO; a kilometre-level difference points to a real bug. The script syntax targets GMAT R2020a and later.
