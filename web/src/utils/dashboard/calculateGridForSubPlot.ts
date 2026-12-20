// it is used to create grid array for gauge chart
export function calculateGridPositions(width: any, height: any, numGrids: any) {
  const gridArray: any = [];

  // if no grid then return empty array
  if (numGrids <= 0) {
    return gridArray;
  }
  // Calculate the aspect ratio of the available space
  const aspectRatio = width / height;

  let numRows = 1;
  let numCols = 1;

  try {
    const optionalGrid = calculateOptimalGrid(numGrids, aspectRatio);
    numRows = optionalGrid.numRows;
    numCols = optionalGrid.numCols;
  } catch (err: any) {
    console.error("Error in calculateGridPositions:", err?.message);
  }

  // width and height for single gauge
  const cellWidth = 100 / numCols;
  const cellHeight = 100 / numRows;

  // will create 2D grid array
  for (let row = 0; row < numRows; row++) {
    for (let col = 0; col < numCols; col++) {
      const grid = {
        left: `${col * cellWidth}%`,
        top: `${row * cellHeight}%`,
        width: `${cellWidth}%`,
        height: `${cellHeight}%`,
      };
      gridArray.push(grid);
    }
  }

  // return grid array, width, height, gridNoOfRow, gridNoOfCol
  return {
    gridArray: gridArray,
    gridWidth: (cellWidth * width) / 100,
    gridHeight: (cellHeight * height) / 100,
    gridNoOfRow: numRows,
    gridNoOfCol: numCols,
  };
}

// Configuration object for chart spacing and padding
const SPACING_CONFIG = {
  horizontal: 15, // Horizontal space between charts (px)
  vertical: 30, // Vertical space between charts (px)
  padding: {
    top: 20, // Top padding for title (px)
    bottom: 52, // Bottom padding for legend/controls (px)
    right: 16, // Right padding (px)
    extraLeft: 16, // Additional left padding beyond margin (px)
  },
};

// Label room may take at most this share of the cell width it would otherwise have; the caller shrinks wider labels.
const MAX_LABEL_ROOM_SHARE = 0.5;

interface TrellisGridCell {
  left: string;
  top: string;
  width: string;
  height: string;
}

export interface TrellisGrid {
  gridArray: TrellisGridCell[];
  gridNoOfRow?: number;
  gridNoOfCol?: number;
  panelHeight?: number;
  // Px left of a cell for value labels; set only when per-column label room was asked for.
  valueLabelRoom?: { firstColumn: number; otherColumns: number };
}

// it is used to create grid array for trellis chart
export function getTrellisGrid(
  width: number,
  height: number,
  numGrids: number,
  leftMargin: number,
  numOfColumns: number = -1,
  axisWidth: number | null = 10,
  // Extra gap before every used column but the first (left) and after every row but the last (bottom);
  // label room never takes a plot below minPlotWidth px.
  cellLabelRoom: { left?: number; bottom?: number; minPlotWidth?: number } = {},
): TrellisGrid {
  if (width <= 0) {
    throw new Error("Width and height must be positive numbers");
  }

  if (leftMargin < 0) {
    throw new Error("Left margin must be non-negative");
  }

  if (typeof numGrids !== "number" || numGrids < 0) {
    throw new Error("Number of grids must be a non-negative number");
  }

  const gridArray: TrellisGridCell[] = [];

  // if no grid then return empty array
  if (numGrids <= 0) {
    return { gridArray: gridArray };
  }

  // Calculate the aspect ratio of the available space
  const aspectRatio = 16 / 9;

  let numRows = 1;
  let numCols = 1;

  try {
    const optionalGrid = calculateOptimalGrid(numGrids, aspectRatio, numOfColumns);
    numRows = optionalGrid.numRows;
    numCols = optionalGrid.numCols;
  } catch (err: any) {
    console.error("Error in calculateGridPositions:", err?.message);
  }

  // Only columns that hold a cell need label room; trailing empty columns of a custom layout do not.
  const usedCols = Math.max(1, Math.min(numCols, numGrids));
  // Each used column's share of the width left once every plot has its minimum.
  const labelBudget =
    cellLabelRoom.left === undefined || cellLabelRoom.minPlotWidth === undefined
      ? Infinity
      : Math.max(
          0,
          Math.floor(
            (width -
              SPACING_CONFIG.padding.right -
              SPACING_CONFIG.padding.extraLeft -
              SPACING_CONFIG.horizontal * (numCols - 1) -
              cellLabelRoom.minPlotWidth * numCols) /
              usedCols,
          ),
        );

  const leftPaddingInPx =
    Math.max(Math.min(leftMargin, labelBudget), axisWidth || 0) + SPACING_CONFIG.padding.extraLeft;

  const plainCellWidthPx =
    (width -
      (SPACING_CONFIG.padding.right + leftPaddingInPx) -
      SPACING_CONFIG.horizontal * (numCols - 1)) /
    numCols;
  // A set axis width widens every column gap the same way it widens the first column.
  const labelRoomLeft =
    cellLabelRoom.left === undefined
      ? 0
      : Math.max(
          0,
          axisWidth || 0,
          Math.min(
            cellLabelRoom.left,
            Math.floor(plainCellWidthPx * MAX_LABEL_ROOM_SHARE),
            labelBudget,
          ),
        );
  const horizontalGap = SPACING_CONFIG.horizontal + labelRoomLeft;
  const verticalGap = SPACING_CONFIG.vertical + (cellLabelRoom.bottom ?? 0);

  const xSpacingBetweenInPx =
    SPACING_CONFIG.horizontal * (numCols - 1) + labelRoomLeft * (usedCols - 1);
  // How many cols
  const xSpacingBetween = (xSpacingBetweenInPx / width) * 100;

  const leftPadding = (leftPaddingInPx / width) * 100;
  const rightPadding = (SPACING_CONFIG.padding.right / width) * 100;

  // width and height for single gauge
  const cellWidthInPx =
    (width - (SPACING_CONFIG.padding.right + leftPaddingInPx) - xSpacingBetweenInPx) / numCols;

  const cellWidth = (100 - (xSpacingBetween + rightPadding + leftPadding)) / numCols;

  // Calculate cell height based on cell width (preferred aspect ratio)
  let cellHeightInPx = cellWidthInPx * 0.4;

  let totalChartHeight =
    cellHeightInPx * numRows +
    verticalGap * (numRows - 1) +
    SPACING_CONFIG.padding.top +
    SPACING_CONFIG.padding.bottom;

  // If the calculated height is smaller than the panel, expand cells to
  // fill the available space instead of leaving blank area at the bottom.
  if (totalChartHeight < height) {
    totalChartHeight = height;
    const availableForCells =
      height -
      SPACING_CONFIG.padding.top -
      SPACING_CONFIG.padding.bottom -
      verticalGap * (numRows - 1);
    cellHeightInPx = availableForCells / numRows;
  }

  const topPadding = (SPACING_CONFIG.padding.top / totalChartHeight) * 100;

  const cellHeight = (cellHeightInPx / totalChartHeight) * 100;

  // will create 2D grid array
  for (let row = 0; row < numRows; row++) {
    for (let col = 0; col < numCols; col++) {
      if (gridArray.length >= numGrids) {
        break;
      }
      const grid = {
        left: `${col * cellWidth + col * ((horizontalGap / width) * 100) + leftPadding}%`,
        top: `${row * cellHeight + row * ((verticalGap / totalChartHeight) * 100) + topPadding}%`,
        width: `${cellWidth}%`,
        height: `${cellHeight}%`,
      };
      gridArray.push(grid);
    }
  }

  // return grid array, width, height, gridNoOfRow, gridNoOfCol
  return {
    gridArray: gridArray,
    gridNoOfRow: numRows,
    gridNoOfCol: numCols,
    panelHeight: totalChartHeight,
    ...(cellLabelRoom.left === undefined
      ? {}
      : { valueLabelRoom: { firstColumn: leftPaddingInPx, otherColumns: horizontalGap } }),
  };
}

function calculateOptimalGrid(
  numGrids: number,
  aspectRatio: number,
  forcedColumns?: number,
): { numRows: number; numCols: number } {
  if (numGrids <= 0) {
    throw new Error("Number of grids must be positive");
  }

  if (aspectRatio <= 0) {
    throw new Error("Aspect ratio must be positive");
  }

  if (forcedColumns && forcedColumns > 0) {
    return {
      numCols: forcedColumns,
      numRows: Math.ceil(numGrids / forcedColumns),
    };
  }

  let numRows = Math.ceil(Math.sqrt(numGrids / aspectRatio));
  let numCols = Math.ceil(numGrids / numRows);

  // Binary search for optimal row count
  while ((numRows - 1) * numCols >= numGrids) {
    numRows--;
    numCols = Math.ceil(numGrids / numRows);
  }

  return { numRows, numCols };
}
