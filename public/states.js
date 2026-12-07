/* ============================================================================
   USA CONQUEST — 50 STATES (shared by server + browser)
   col/row = position on the clean tile map (12 x 8 grid)
   n       = real land borders (+ sea routes: AK<->WA, HI<->CA)
   ============================================================================ */
(function (root) {
  const STATES = [
    { id: "AK", name: "Alaska", col: 0, row: 0, n: ["WA"] },
    { id: "ME", name: "Maine", col: 11, row: 0, n: ["NH"] },

    { id: "WI", name: "Wisconsin", col: 6, row: 1, n: ["IL", "IA", "MI", "MN"] },
    { id: "VT", name: "Vermont", col: 10, row: 1, n: ["MA", "NH", "NY"] },
    { id: "NH", name: "New Hampshire", col: 11, row: 1, n: ["ME", "MA", "VT"] },

    { id: "WA", name: "Washington", col: 1, row: 2, n: ["ID", "OR", "AK"] },
    { id: "ID", name: "Idaho", col: 2, row: 2, n: ["MT", "NV", "OR", "UT", "WA", "WY"] },
    { id: "MT", name: "Montana", col: 3, row: 2, n: ["ID", "ND", "SD", "WY"] },
    { id: "ND", name: "North Dakota", col: 4, row: 2, n: ["MN", "MT", "SD"] },
    { id: "MN", name: "Minnesota", col: 5, row: 2, n: ["IA", "ND", "SD", "WI"] },
    { id: "IL", name: "Illinois", col: 6, row: 2, n: ["IN", "IA", "KY", "MO", "WI"] },
    { id: "MI", name: "Michigan", col: 7, row: 2, n: ["IN", "OH", "WI"] },
    { id: "NY", name: "New York", col: 9, row: 2, n: ["CT", "MA", "NJ", "PA", "VT"] },
    { id: "MA", name: "Massachusetts", col: 10, row: 2, n: ["CT", "NH", "NY", "RI", "VT"] },

    { id: "OR", name: "Oregon", col: 1, row: 3, n: ["CA", "ID", "NV", "WA"] },
    { id: "NV", name: "Nevada", col: 2, row: 3, n: ["AZ", "CA", "ID", "OR", "UT"] },
    { id: "WY", name: "Wyoming", col: 3, row: 3, n: ["CO", "ID", "MT", "NE", "SD", "UT"] },
    { id: "SD", name: "South Dakota", col: 4, row: 3, n: ["IA", "MN", "MT", "NE", "ND", "WY"] },
    { id: "IA", name: "Iowa", col: 5, row: 3, n: ["IL", "MN", "MO", "NE", "SD", "WI"] },
    { id: "IN", name: "Indiana", col: 6, row: 3, n: ["IL", "KY", "MI", "OH"] },
    { id: "OH", name: "Ohio", col: 7, row: 3, n: ["IN", "KY", "MI", "PA", "WV"] },
    { id: "PA", name: "Pennsylvania", col: 8, row: 3, n: ["DE", "MD", "NJ", "NY", "OH", "WV"] },
    { id: "NJ", name: "New Jersey", col: 9, row: 3, n: ["DE", "NY", "PA"] },
    { id: "CT", name: "Connecticut", col: 10, row: 3, n: ["MA", "NY", "RI"] },
    { id: "RI", name: "Rhode Island", col: 11, row: 3, n: ["CT", "MA"] },

    { id: "CA", name: "California", col: 1, row: 4, n: ["AZ", "NV", "OR", "HI"] },
    { id: "UT", name: "Utah", col: 2, row: 4, n: ["AZ", "CO", "ID", "NV", "WY"] },
    { id: "CO", name: "Colorado", col: 3, row: 4, n: ["KS", "NE", "NM", "OK", "UT", "WY"] },
    { id: "NE", name: "Nebraska", col: 4, row: 4, n: ["CO", "IA", "KS", "MO", "SD", "WY"] },
    { id: "MO", name: "Missouri", col: 5, row: 4, n: ["AR", "IL", "IA", "KS", "KY", "NE", "OK", "TN"] },
    { id: "KY", name: "Kentucky", col: 6, row: 4, n: ["IL", "IN", "MO", "OH", "TN", "VA", "WV"] },
    { id: "WV", name: "West Virginia", col: 7, row: 4, n: ["KY", "MD", "OH", "PA", "VA"] },
    { id: "VA", name: "Virginia", col: 8, row: 4, n: ["KY", "MD", "NC", "TN", "WV"] },
    { id: "MD", name: "Maryland", col: 9, row: 4, n: ["DE", "PA", "VA", "WV"] },
    { id: "DE", name: "Delaware", col: 10, row: 4, n: ["MD", "NJ", "PA"] },

    { id: "AZ", name: "Arizona", col: 2, row: 5, n: ["CA", "NM", "NV", "UT"] },
    { id: "NM", name: "New Mexico", col: 3, row: 5, n: ["AZ", "CO", "OK", "TX"] },
    { id: "KS", name: "Kansas", col: 4, row: 5, n: ["CO", "MO", "NE", "OK"] },
    { id: "AR", name: "Arkansas", col: 5, row: 5, n: ["LA", "MS", "MO", "OK", "TN", "TX"] },
    { id: "TN", name: "Tennessee", col: 6, row: 5, n: ["AL", "AR", "GA", "KY", "MS", "MO", "NC", "VA"] },
    { id: "NC", name: "North Carolina", col: 7, row: 5, n: ["GA", "SC", "TN", "VA"] },
    { id: "SC", name: "South Carolina", col: 8, row: 5, n: ["GA", "NC"] },

    { id: "OK", name: "Oklahoma", col: 4, row: 6, n: ["AR", "CO", "KS", "MO", "NM", "TX"] },
    { id: "LA", name: "Louisiana", col: 5, row: 6, n: ["AR", "MS", "TX"] },
    { id: "MS", name: "Mississippi", col: 6, row: 6, n: ["AL", "AR", "LA", "TN"] },
    { id: "AL", name: "Alabama", col: 7, row: 6, n: ["FL", "GA", "MS", "TN"] },
    { id: "GA", name: "Georgia", col: 8, row: 6, n: ["AL", "FL", "NC", "SC", "TN"] },

    { id: "HI", name: "Hawaii", col: 0, row: 7, n: ["CA"] },
    { id: "TX", name: "Texas", col: 4, row: 7, n: ["AR", "LA", "NM", "OK"] },
    { id: "FL", name: "Florida", col: 9, row: 7, n: ["AL", "GA"] }
  ];

  const api = { STATES, COLS: 12, ROWS: 8 };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.USA_MAP = api;
})(typeof window !== "undefined" ? window : globalThis);
