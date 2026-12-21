# Airframe dimensions

Source URLs and the access date (20 December 2026) are recorded per type in
[airframes.js](../game/src/airframes.js). The table represents conventional
passenger versions. Engine and cabin options vary. Dimensions
are in metres and angles in degrees. Diameter denotes maximum fuselage width. R44 span denotes main rotor diameter and length
excludes rotor sweep. Its landing gear values represent the skid footprint.

Observed fields are taken from linked specifications, planning drawings or
regulatory documents. Derived fields are calculated from cited dimensions.
Estimated fields are modelling choices. Gear positions and
engine station are fractions of overall length measured from the nose.
For wing jets and turboprops the engine station locates the front of the
nacelle. Rear jets use a reference point 41% along the pod. The C172 spinner
and R44 hub use nose-specific geometry. Track
is the full width between main gear centres. Engine offset is measured from the
centreline. Sweep and dihedral are approximate visual values, and window counts
represent a generic cabin layout. Engine diameter represents the external
nacelle, which varies by engine. Zero indicates an inapplicable dimension.
Aircraft configuration names and shape categories describe the visual model.
The S suffix is an internal label for sharklets.

The Airbus A320 family sources include drawings of sharklet variants. Fence
span is the nominal 34.1 m configuration. The 737-800 uses the winglet-equipped
span. The E190 and E195 represent first-generation aircraft. The CJ4 uses
Gen2 dimensions. The R44 uses fuselage length and main rotor diameter. Where a drawing or specification does not
supply an exact modelling parameter, the value remains Estimated. These
figures support visual simulation and are unsuitable for airport planning.

Only numeric facts and modelling assumptions are transcribed. No manufacturer drawing, manual, photo or model is redistributed. The source documents retain their publishers’ terms. The E190 manual was checked through indexed copies. The E195 uses EASA type
[certificate IM.A.071, issue 27](https://www.easa.europa.eu/en/downloads/7382/en#page=25), which lists 38.66 m length, 28.72 m span and
10.57 m height. Earlier Embraer drawings give 10.55 m height. Its width remains
Estimated.

## A220-300 dimensions

[Airbus aircraft characteristics, October 2026](https://mediaassets.airbus.com/pm_38_945_945825-4xwkn1oo4y.pdf?fileName=a220-aircraft-characteristics-publication-acp-oct-2026.pdf#page=114),
table 5 and figure 1 on PDF pages 114–118, give the -300 dimensions.
Use width BB (3.5052 m), height C, loaded span E and main gear track Y.
Divide W (3.3883 m), W + Z (15.306 m wheelbase) and K (12.1666 m)
by the rounded length of 38.7 m for the two gear stations and intake.
The nacelle extends from BB/2 + Q (2.4511 m clearance from the hull)
to P (6.6802 m from the centreline). The midpoint gives the offset
and the difference gives the external diameter. The wing root and the
profile of the cowl are Estimated.

## Turboprop dimensions

The [New Zealand CAA width
table](https://www.aviation.govt.nz/assets/rules/advisory-circulars/AC139-04.pdf#page=25)
lists 2.86 m maximum fuselage width for the ATR 72. This table was checked
through an indexed copy. The [ATR
brochure](https://www.atr-aircraft.com/wp-content/uploads/2020/07/Factsheets_-_ATR_72-600.pdf)
shows 8.10 m between engines and 3.93 m propeller diameter. The engine offset
is half the spacing. The drawing shows 4.10 m gear track and 10.77 m wheelbase.
Nose and main gear stations are estimated from the nose, with that wheelbase.

The [Dash 8-400 planning manual](https://dehavillandportal.com/assets/public-documents/D8400-APM.pdf)
and ICAO aircraft table describe the wide nacelle-mounted gear.
The wheelbase is approximately 14 m. Nose and main stations and the centreline
track remain Estimated. Outer wheel span and centreline track differ. The
4.11 m propeller diameter and engine offset remain Estimated in this table.

## Vertical stabilizers

The [fin profiles](../game/src/aircraft-fin.js) are Estimated on 20 December 2026. They use distances forward from the tail in metres, independent of cabin length. The 737 profile follows the swept trailing edge and low dorsal extension in [Boeing D6-38A004, revision K, section 2.2.2](https://www.boeing.com/content/dam/boeing/v2/airports/acaps/737MAX_RevK.pdf#page=26). The 1.6 m tip chord is a visual estimate from the scale drawing. The -800 shares this approximation. The A319, A320 and A321 use the same fin dimensions across both wingtip variants, consistent with the [DLR family comparison](https://elib.dlr.de/141183/1/2020_dlrmagazine-164.pdf#page=10). The table retains each aircraft's overall height. The outline includes a small section inside the fuselage for a continuous join.
