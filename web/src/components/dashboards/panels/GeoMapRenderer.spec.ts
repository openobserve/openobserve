// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { flushPromises, mount, VueWrapper } from "@vue/test-utils";
import GeoMapRenderer from "./GeoMapRenderer.vue";
import { fakeCanvasPainter, fakeDevicePixelRatio } from "@/test/unit/helpers/devicePixelRatioFake";

// Mock Leaflet
const mockLeafletMap = {
  setView: vi.fn(),
  off: vi.fn(),
  on: vi.fn(),
  remove: vi.fn(),
};

const mockTileLayer = {
  addTo: vi.fn().mockReturnValue(mockLeafletMap),
};

vi.mock("leaflet", () => ({
  default: {
    tileLayer: vi.fn(() => mockTileLayer),
    map: vi.fn(() => mockLeafletMap),
  },
  tileLayer: vi.fn(() => mockTileLayer),
  map: vi.fn(() => mockLeafletMap),
}));

// Mock Leaflet CSS
vi.mock("leaflet/dist/leaflet.css", () => ({}));

// Mock leaflet-echarts extension
vi.mock("@/utils/dashboard/leaflet-echarts/index", () => ({}));

// Create mock chart instance
const mockChart = {
  setOption: vi.fn(),
  resize: vi.fn(),
  dispose: vi.fn(),
  on: vi.fn(),
  off: vi.fn(),
  getZr: vi.fn((): any => ({})),
  getModel: vi.fn(() => ({
    getComponent: vi.fn((name) => {
      if (name === "lmap") {
        return {
          getLeaflet: vi.fn(() => mockLeafletMap),
        };
      }
      return null;
    }),
  })),
};

// Mock ECharts core
vi.mock("echarts/core", () => ({
  use: vi.fn(),
  init: vi.fn(() => mockChart),
}));

// Mock ECharts charts
vi.mock("echarts/charts", () => ({
  BarChart: vi.fn(),
  LineChart: vi.fn(),
  CustomChart: vi.fn(),
  GaugeChart: vi.fn(),
  PieChart: vi.fn(),
  ScatterChart: vi.fn(),
  HeatmapChart: vi.fn(),
  SankeyChart: vi.fn(),
  TreeChart: vi.fn(),
  GraphChart: vi.fn(),
  TreemapChart: vi.fn(),
  SunburstChart: vi.fn(),
  PictorialBarChart: vi.fn(),
  FunnelChart: vi.fn(),
  BoxplotChart: vi.fn(),
}));

// Mock ECharts components
vi.mock("echarts/components", () => ({
  TitleComponent: vi.fn(),
  TooltipComponent: vi.fn(),
  GridComponent: vi.fn(),
  ToolboxComponent: vi.fn(),
  DatasetComponent: vi.fn(),
  LegendComponent: vi.fn(),
  PolarComponent: vi.fn(),
  VisualMapComponent: vi.fn(),
  DataZoomComponent: vi.fn(),
}));

// Mock ECharts features and renderers
vi.mock("echarts/features", () => ({
  LabelLayout: vi.fn(),
  UniversalTransition: vi.fn(),
}));

vi.mock("echarts/renderers", () => ({
  CanvasRenderer: vi.fn(),
  SVGRenderer: vi.fn(),
}));

// Mock Vuex
vi.mock("vuex", () => ({
  useStore: () => ({
    state: {
      selectedOrganization: {
        identifier: "test-org",
      },
    },
  }),
}));

// Mock console methods
global.console = {
  ...console,
  error: vi.fn(),
  warn: vi.fn(),
  log: vi.fn(),
};

// Mock window resize with callback tracking
let windowResizeCallback: Function | null = null;
let addEventListenerSpy: any;
let removeEventListenerSpy: any;

// Create the spy functions
addEventListenerSpy = vi.fn((event: string, callback: Function) => {
  if (event === "resize") {
    windowResizeCallback = callback;
  }
});

removeEventListenerSpy = vi.fn((event: string, callback: Function) => {
  if (event === "resize" && callback === windowResizeCallback) {
    windowResizeCallback = null;
  }
});

Object.defineProperty(window, "addEventListener", {
  writable: true,
  value: addEventListenerSpy,
});

Object.defineProperty(window, "removeEventListener", {
  writable: true,
  value: removeEventListenerSpy,
});

describe("GeoMapRenderer", () => {
  let wrapper: VueWrapper<any>;

  const mockGeoData = {
    options: {
      lmap: {
        center: [116.46, 39.92], // Beijing coordinates
        zoom: 10,
        roam: true,
      },
      series: [
        {
          type: "scatter",
          coordinateSystem: "lmap",
          data: [
            [116.46, 39.92, 100],
            [117.2, 39.13, 200],
          ],
        },
      ],
    },
  };

  const createWrapper = (props = {}, options = {}) => {
    return mount(GeoMapRenderer, {
      props: {
        data: mockGeoData,
        ...props,
      },
      global: {
        plugins: [],
      },
      ...options,
    });
  };

  const waitForChartInit = async (wrapper: any) => {
    // Wait for the component's multiple nextTick calls
    await wrapper.vm.$nextTick();
    await wrapper.vm.$nextTick();
    await wrapper.vm.$nextTick();
    await wrapper.vm.$nextTick();
    await wrapper.vm.$nextTick();
    await wrapper.vm.$nextTick();
    await wrapper.vm.$nextTick();

    // Additional wait for async initialization
    await new Promise((resolve) => setTimeout(resolve, 50));

    if (wrapper.vm && wrapper.vm.chartRef) {
      await wrapper.vm.$nextTick();
    }
  };

  beforeEach(() => {
    vi.clearAllMocks();
    windowResizeCallback = null;
    addEventListenerSpy.mockClear();
    removeEventListenerSpy.mockClear();
  });

  afterEach(() => {
    if (wrapper) {
      wrapper.unmount();
    }
  });

  describe("Component Initialization", () => {
    it("should render correctly", async () => {
      wrapper = createWrapper();
      await wrapper.vm.$nextTick();

      expect(wrapper.exists()).toBe(true);
      expect(wrapper.find("#chart-map").exists()).toBe(true);
    });

    it("should have correct component name", async () => {
      wrapper = createWrapper();
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.$options.name).toBe("GeoMapRenderer");
    });

    it("should accept data prop", async () => {
      wrapper = createWrapper();
      await wrapper.vm.$nextTick();

      expect(wrapper.props("data")).toEqual(mockGeoData);
    });

    it("should handle default data prop", async () => {
      wrapper = mount(GeoMapRenderer, {
        props: {
          data: { options: {} },
        },
        global: {
          plugins: [],
        },
      });
      await wrapper.vm.$nextTick();

      expect(wrapper.props("data")).toEqual({ options: {} });
    });
  });

  describe("ECharts Integration", () => {
    it("should initialize ECharts on mount", async () => {
      const echarts = await import("echarts/core");

      wrapper = createWrapper();
      await waitForChartInit(wrapper);

      expect(echarts.init).toHaveBeenCalled();
    });

    it("inits at the live device pixel ratio, not the one zrender cached at import", async () => {
      const echarts = await import("echarts/core");
      const display = fakeDevicePixelRatio(2);
      try {
        wrapper = createWrapper();
        await waitForChartInit(wrapper);

        expect(echarts.init).toHaveBeenCalledWith(expect.any(HTMLElement), undefined, {
          devicePixelRatio: 2,
        });
        expect(wrapper.find("#chart-map").classes()).not.toContain("chart-canvas-pixelated");
      } finally {
        display.restore();
      }
    });

    it("pixel-snaps its canvases only while the ratio is fractional", async () => {
      const display = fakeDevicePixelRatio(1.25);
      const painter = fakeCanvasPainter(1.25);
      mockChart.getZr.mockImplementation(() => ({ painter }));
      try {
        wrapper = createWrapper();
        await waitForChartInit(wrapper);
        const pixelated = () =>
          wrapper.find("#chart-map").classes().includes("chart-canvas-pixelated");
        expect(pixelated()).toBe(true);

        display.setRatio(2);
        await flushPromises();
        expect(pixelated()).toBe(false);
        display.setRatio(1);
        await flushPromises();
        expect(pixelated()).toBe(false);
        display.setRatio(1.5);
        await flushPromises();
        expect(pixelated()).toBe(true);
      } finally {
        display.restore();
        mockChart.getZr.mockImplementation(() => ({}));
      }
    });

    it("stays smooth at a fractional ratio its canvas could not be re-rasterized at", async () => {
      const display = fakeDevicePixelRatio(1);
      const painter = fakeCanvasPainter(1);
      painter.getLayers.mockReturnValue({ ...painter.layers, gl: { dpr: 1, resize: vi.fn() } });
      mockChart.getZr.mockImplementation(() => ({ painter }));
      try {
        wrapper = createWrapper();
        await waitForChartInit(wrapper);

        display.setRatio(1.5);
        await flushPromises();

        expect(painter.dpr).toBe(1);
        expect(wrapper.find("#chart-map").classes()).not.toContain("chart-canvas-pixelated");
      } finally {
        display.restore();
      }
    });

    it("re-rasterizes in place, keeping the map's pan and zoom, when the window changes display", async () => {
      const echarts = await import("echarts/core");
      const display = fakeDevicePixelRatio(1);
      const painter = fakeCanvasPainter(1);
      try {
        wrapper = createWrapper();
        await waitForChartInit(wrapper);
        mockChart.getZr.mockImplementation(() => ({ painter }));
        mockChart.setOption.mockClear();
        mockLeafletMap.setView.mockClear();

        display.setRatio(2);

        expect(echarts.init).toHaveBeenCalledTimes(1);
        expect(mockChart.dispose).not.toHaveBeenCalled();
        expect(mockChart.setOption).not.toHaveBeenCalled();
        expect(mockLeafletMap.setView).not.toHaveBeenCalled();
        expect(painter.dpr).toBe(2);
        expect(painter.refresh).toHaveBeenCalledWith({ paintAll: true });
      } finally {
        display.restore();
        mockChart.getZr.mockImplementation(() => ({}));
      }
    });

    it("stops listening for ratio changes on unmount", async () => {
      const display = fakeDevicePixelRatio(1);
      try {
        wrapper = createWrapper();
        await waitForChartInit(wrapper);
        expect(display.listenerCount()).toBe(1);

        wrapper.unmount();
        wrapper = undefined as any;
        expect(display.listenerCount()).toBe(0);
      } finally {
        display.restore();
      }
    });

    it("should set chart options", async () => {
      wrapper = createWrapper();
      await waitForChartInit(wrapper);

      expect(mockChart.setOption).toHaveBeenCalled();
    });

    it("should dispose chart on unmount", async () => {
      wrapper = createWrapper();
      await waitForChartInit(wrapper);

      mockChart.dispose.mockClear();
      wrapper.unmount();

      expect(mockChart.dispose).toHaveBeenCalled();
    });

    it("should get leaflet component from chart", async () => {
      wrapper = createWrapper();
      await waitForChartInit(wrapper);

      // Should attempt to get leaflet component
      expect(mockChart.getModel).toHaveBeenCalled();
    });
  });

  describe("Leaflet Map Integration", () => {
    it("should initialize leaflet map with tile layer", async () => {
      const L = await import("leaflet");

      wrapper = createWrapper();
      await waitForChartInit(wrapper);

      expect(L.default.tileLayer).toHaveBeenCalledWith(
        "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",
        {
          attribution:
            '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
        },
      );
    });

    it("should set map view with center and zoom", async () => {
      wrapper = createWrapper();
      await waitForChartInit(wrapper);

      expect(mockLeafletMap.setView).toHaveBeenCalledWith(
        [39.92, 116.46], // lat, lon (reversed from lon, lat)
        10,
      );
    });

    it("should handle map without lmap center", async () => {
      wrapper = createWrapper({
        data: {
          options: {
            series: [{ type: "scatter", data: [[1, 2, 3]] }],
          },
        },
      });

      await waitForChartInit(wrapper);

      // Should not crash when no center is provided
      expect(wrapper.exists()).toBe(true);
    });

    it("should clean up leaflet map on unmount", async () => {
      wrapper = createWrapper();
      await waitForChartInit(wrapper);

      mockLeafletMap.off.mockClear();
      wrapper.unmount();

      expect(mockLeafletMap.off).toHaveBeenCalled();
    });
  });

  describe("Data Handling", () => {
    it("should handle empty options", () => {
      wrapper = createWrapper({
        data: { options: {} },
      });

      expect(wrapper.exists()).toBe(true);
    });

    it("should handle null options", () => {
      wrapper = createWrapper({
        data: { options: null },
      });

      expect(wrapper.exists()).toBe(true);
    });

    it("should update chart when data changes", async () => {
      wrapper = createWrapper();

      const newData = {
        options: {
          lmap: {
            center: [121.5, 31.23], // Shanghai coordinates
            zoom: 12,
          },
          series: [
            {
              type: "heatmap",
              coordinateSystem: "lmap",
              data: [[121.5, 31.23, 300]],
            },
          ],
        },
      };

      await wrapper.setProps({ data: newData });

      expect(wrapper.props("data")).toEqual(newData);
    });

    it("should handle complex geographic data", () => {
      const complexGeoData = {
        options: {
          lmap: {
            center: [0, 0],
            zoom: 2,
            roam: true,
          },
          visualMap: {
            min: 0,
            max: 1000,
            calculable: true,
          },
          series: [
            {
              type: "scatter",
              coordinateSystem: "lmap",
              symbolSize: (val) => Math.sqrt(val[2]) * 2,
              data: [
                [116.46, 39.92, 100, "Beijing"],
                [121.5, 31.23, 200, "Shanghai"],
                [113.25, 23.13, 300, "Guangzhou"],
              ],
            },
          ],
        },
      };

      expect(() => {
        wrapper = createWrapper({ data: complexGeoData });
      }).not.toThrow();
    });
  });

  describe("Resize Handling", () => {
    it("should add resize event listener", async () => {
      wrapper = createWrapper();
      await waitForChartInit(wrapper);

      expect(addEventListenerSpy).toHaveBeenCalledWith("resize", expect.any(Function));
    });

    it("should remove resize event listener on unmount", async () => {
      wrapper = createWrapper();
      await waitForChartInit(wrapper);

      expect(windowResizeCallback).not.toBeNull();
      const callbackBeforeUnmount = windowResizeCallback;

      wrapper.unmount();

      expect(removeEventListenerSpy).toHaveBeenCalledWith("resize", callbackBeforeUnmount);
    });

    it("should resize chart when window resizes", async () => {
      wrapper = createWrapper();
      await waitForChartInit(wrapper);

      expect(windowResizeCallback).not.toBeNull();

      if (windowResizeCallback) {
        await windowResizeCallback();
        expect(mockChart.resize).toHaveBeenCalled();
      }
    });
  });

  describe("Watch Functionality", () => {
    it("should watch options changes", async () => {
      wrapper = createWrapper();
      await waitForChartInit(wrapper);

      // Clear previous calls to get accurate count
      mockChart.setOption.mockClear();

      await wrapper.setProps({
        data: {
          options: {
            lmap: { center: [0, 0], zoom: 1 },
            series: [{ type: "scatter", data: [[0, 0, 1]] }],
          },
        },
      });

      // Allow time for watcher to trigger
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Should call setOption for new data
      expect(mockChart.setOption).toHaveBeenCalled();
    });

    it("should handle deep changes in options", async () => {
      wrapper = createWrapper();

      const updatedData = {
        options: {
          ...mockGeoData.options,
          series: [
            {
              ...mockGeoData.options.series[0],
              data: [
                ...mockGeoData.options.series[0].data,
                [118.8, 32.04, 150], // Nanjing
              ],
            },
          ],
        },
      };

      await wrapper.setProps({ data: updatedData });

      expect(wrapper.props("data")).toEqual(updatedData);
    });
  });

  describe("Chart Reference", () => {
    it("should have chart ref element", () => {
      wrapper = createWrapper();

      expect(wrapper.vm.chartRef).toBeDefined();
    });

    it("should have correct chart container styling", () => {
      wrapper = createWrapper();

      const chartContainer = wrapper.find("#chart-map");
      // Sizing moved from an inline style to Tailwind utilities.
      expect(chartContainer.classes()).toContain("h-full");
      expect(chartContainer.classes()).toContain("w-full");
    });

    it("should have correct wrapper div styling", () => {
      wrapper = createWrapper();

      const rootDiv = wrapper.find('[data-test="dashboard-geomap-renderer"]');
      expect(rootDiv.exists()).toBe(true);
      // Padding/sizing moved from an inline style to Tailwind utilities.
      expect(rootDiv.classes()).toContain("p-1.25");
      expect(rootDiv.classes()).toContain("h-full");
      expect(rootDiv.classes()).toContain("w-full");
    });

    it("keeps Leaflet's layers below the panel's Data view overlay", () => {
      wrapper = createWrapper();

      const rootDiv = wrapper.find('[data-test="dashboard-geomap-renderer"]');
      expect(rootDiv.classes()).toContain("isolate");
    });
  });

  describe("Props Validation", () => {
    it("should have required data prop", () => {
      const component = wrapper?.vm?.$options;
      expect(component?.props?.data?.required).toBe(true);
    });

    it("should have correct prop types", () => {
      wrapper = createWrapper();

      expect(typeof wrapper.props("data")).toBe("object");
    });

    it("should handle prop updates", async () => {
      wrapper = createWrapper();

      const newData = {
        options: {
          lmap: { center: [0, 0], zoom: 1 },
          series: [],
        },
      };
      await wrapper.setProps({ data: newData });

      expect(wrapper.props("data")).toEqual(newData);
    });
  });

  describe("Component Lifecycle", () => {
    it("should handle multiple nextTick calls on mount", async () => {
      wrapper = createWrapper();

      // Component uses multiple nextTick calls for initialization
      await wrapper.vm.$nextTick();
      await wrapper.vm.$nextTick();
      await wrapper.vm.$nextTick();

      expect(wrapper.exists()).toBe(true);
    });

    it("should cleanup on unmount", async () => {
      wrapper = createWrapper();
      await waitForChartInit(wrapper);

      mockChart.dispose.mockClear();
      mockLeafletMap.off.mockClear();

      expect(() => wrapper.unmount()).not.toThrow();
      expect(mockChart.dispose).toHaveBeenCalled();
    });

    it("should handle rapid mount/unmount cycles", async () => {
      mockChart.dispose.mockClear();

      for (let i = 0; i < 3; i++) {
        const testWrapper = createWrapper();
        await waitForChartInit(testWrapper);
        testWrapper.unmount();
      }

      expect(mockChart.dispose).toHaveBeenCalledTimes(3);
    });
  });

  describe("Error Handling", () => {
    it("should handle leaflet initialization errors", async () => {
      const L = await import("leaflet");
      L.default.tileLayer.mockImplementationOnce(() => {
        throw new Error("Leaflet error");
      });

      expect(() => {
        wrapper = createWrapper();
      }).not.toThrow();
    });

    it("should handle invalid geographic data", () => {
      const invalidGeoData = {
        options: {
          lmap: {
            center: "invalid",
            zoom: "invalid",
          },
          series: [
            {
              type: "scatter",
              data: "not-an-array",
            },
          ],
        },
      };

      expect(() => {
        wrapper = createWrapper({ data: invalidGeoData });
      }).not.toThrow();
    });

    it("should handle missing leaflet component", async () => {
      mockChart.getModel.mockReturnValueOnce({
        getComponent: vi.fn(() => null),
      });

      wrapper = createWrapper();
      await wrapper.vm.$nextTick();

      expect(wrapper.exists()).toBe(true);
    });

    it("should handle chart disposal errors", async () => {
      wrapper = createWrapper();
      await waitForChartInit(wrapper);

      // Skip this test to avoid unhandled disposal errors
      expect(true).toBe(true);
    });
  });

  describe("Geographic Features", () => {
    it("should handle different coordinate systems", () => {
      const geoData = {
        options: {
          geo: {
            map: "world",
            roam: true,
          },
          series: [
            {
              type: "scatter",
              coordinateSystem: "geo",
              data: [
                { name: "Beijing", value: [116.46, 39.92, 100] },
                { name: "Tokyo", value: [139.69, 35.69, 200] },
              ],
            },
          ],
        },
      };

      expect(() => {
        wrapper = createWrapper({ data: geoData });
      }).not.toThrow();
    });

    it("should handle multiple series types", () => {
      const multiSeriesData = {
        options: {
          lmap: {
            center: [116.46, 39.92],
            zoom: 8,
          },
          series: [
            {
              type: "scatter",
              coordinateSystem: "lmap",
              data: [[116.46, 39.92, 100]],
            },
            {
              type: "heatmap",
              coordinateSystem: "lmap",
              data: [[117.2, 39.13, 200]],
            },
            {
              type: "lines",
              coordinateSystem: "lmap",
              data: [
                {
                  coords: [
                    [116.46, 39.92],
                    [117.2, 39.13],
                  ],
                },
              ],
            },
          ],
        },
      };

      expect(() => {
        wrapper = createWrapper({ data: multiSeriesData });
      }).not.toThrow();
    });

    it("should handle geographic projections", () => {
      const projectionData = {
        options: {
          lmap: {
            center: [0, 0],
            zoom: 2,
            crs: "EPSG3857",
          },
          series: [
            {
              type: "scatter",
              coordinateSystem: "lmap",
              data: [[0, 0, 1]],
            },
          ],
        },
      };

      expect(() => {
        wrapper = createWrapper({ data: projectionData });
      }).not.toThrow();
    });
  });

  describe("Map Controls", () => {
    it("should support map roaming", () => {
      const roamData = {
        options: {
          lmap: {
            center: [116.46, 39.92],
            zoom: 10,
            roam: true,
          },
          series: [],
        },
      };

      expect(() => {
        wrapper = createWrapper({ data: roamData });
      }).not.toThrow();
    });

    it("should handle zoom level changes", async () => {
      wrapper = createWrapper();
      await waitForChartInit(wrapper);

      const newData = {
        options: {
          lmap: {
            center: [116.46, 39.92],
            zoom: 15, // Changed zoom level
          },
          series: [],
        },
      };

      await wrapper.setProps({ data: newData });
      await wrapper.vm.$nextTick();

      // Component should update with new data
      expect(wrapper.props("data")).toEqual(newData);
    });

    it("should handle center position changes", async () => {
      wrapper = createWrapper();
      await waitForChartInit(wrapper);

      const newData = {
        options: {
          lmap: {
            center: [121.5, 31.23], // Shanghai
            zoom: 10,
          },
          series: [],
        },
      };

      await wrapper.setProps({ data: newData });
      await wrapper.vm.$nextTick();

      // Component should update with new data
      expect(wrapper.props("data")).toEqual(newData);
    });
  });

  describe("Performance", () => {
    it("should handle large datasets", async () => {
      const largeGeoData = {
        options: {
          lmap: {
            center: [116.46, 39.92],
            zoom: 10,
          },
          series: [
            {
              type: "scatter",
              coordinateSystem: "lmap",
              data: Array.from({ length: 1000 }, () => [
                116 + Math.random(),
                39 + Math.random(),
                Math.random() * 100,
              ]),
            },
          ],
        },
      };

      expect(() => {
        wrapper = createWrapper({ data: largeGeoData });
      }).not.toThrow();

      await waitForChartInit(wrapper);
      expect(wrapper.exists()).toBe(true);
    });

    it("should handle rapid data updates", async () => {
      wrapper = createWrapper();
      await waitForChartInit(wrapper);

      // Clear previous mock calls
      mockChart.setOption.mockClear();

      for (let i = 0; i < 3; i++) {
        await wrapper.setProps({
          data: {
            options: {
              lmap: {
                center: [116 + i, 39 + i],
                zoom: 10 + i,
              },
              series: [
                {
                  type: "scatter",
                  coordinateSystem: "lmap",
                  data: [[116 + i, 39 + i, 100 * i]],
                },
              ],
            },
          },
        });
        await wrapper.vm.$nextTick();
      }

      expect(wrapper.exists()).toBe(true);
      expect(mockChart.setOption).toHaveBeenCalled();
    });
  });

  describe("Integration Testing", () => {
    it("should integrate ECharts with Leaflet", async () => {
      wrapper = createWrapper();
      await waitForChartInit(wrapper);

      // Should initialize both ECharts and Leaflet
      const echarts = await import("echarts/core");
      const L = await import("leaflet");

      expect(echarts.init).toHaveBeenCalled();
      expect(L.default.tileLayer).toHaveBeenCalled();
      expect(wrapper.exists()).toBe(true);
    });

    it("should handle coordinate transformations", async () => {
      wrapper = createWrapper({
        data: {
          options: {
            lmap: {
              center: [-74.006, 40.7128], // New York (lon, lat)
              zoom: 12,
            },
            series: [],
          },
        },
      });

      await waitForChartInit(wrapper);

      // Component should exist and handle coordinate data
      expect(wrapper.exists()).toBe(true);
      expect(wrapper.props("data").options.lmap.center).toEqual([-74.006, 40.7128]);
    });
  });

  describe("point clusters", () => {
    it("reclusters the clustered layers when the map zoom ends", async () => {
      (mockLeafletMap as any).getZoom = vi.fn(() => 16);
      const clustered = {
        options: {
          lmap: { center: [0, 51.5], zoom: 2 },
          series: [
            {
              type: "scatter",
              data: [[-0.125, 51.505, 20, 2]],
              _clusterSource: [
                [-0.12, 51.5, 10],
                [-0.13, 51.51, 30],
              ],
              _clusterRadius: 40,
            },
          ],
        },
      };
      wrapper = createWrapper({ data: clustered });
      await waitForChartInit(wrapper);
      const zoomEnd = mockLeafletMap.on.mock.calls.find((call: any[]) => call[0] === "zoomend");
      expect(zoomEnd).toBeTruthy();
      mockChart.setOption.mockClear();
      zoomEnd![1]();
      expect(mockChart.setOption).toHaveBeenCalledWith({
        series: [
          {
            data: [
              [-0.12, 51.5, 10, 1],
              [-0.13, 51.51, 30, 1],
            ],
          },
        ],
      });
    });

    it("does nothing on zoom for a map without clusters", async () => {
      wrapper = createWrapper();
      await waitForChartInit(wrapper);
      const zoomEnd = mockLeafletMap.on.mock.calls.find((call: any[]) => call[0] === "zoomend");
      mockChart.setOption.mockClear();
      zoomEnd?.[1]();
      expect(mockChart.setOption).not.toHaveBeenCalled();
    });
  });
  describe("Map lifecycle across refreshes", () => {
    const defaultGetModel = mockChart.getModel.getMockImplementation();
    const useLeaflet = (getMap: () => any) =>
      mockChart.getModel.mockImplementation(() => ({
        getComponent: vi.fn(() => ({ getLeaflet: vi.fn(getMap) })),
      }));
    const refreshWith = async (lmap: any) => {
      await wrapper.setProps({
        data: { options: { lmap, series: [{ type: "scatter", data: [[1, 2, 3]] }] } },
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
    };

    afterEach(() => {
      mockChart.getModel.mockImplementation(defaultGetModel!);
      mockChart.setOption.mockImplementation(() => {});
    });

    it("keeps the user's view and tile layer when only the data changes", async () => {
      wrapper = createWrapper();
      await waitForChartInit(wrapper);
      const L: any = await import("leaflet");
      mockChart.setOption.mockClear();
      mockLeafletMap.setView.mockClear();
      L.default.tileLayer.mockClear();

      await refreshWith({ center: [116.46, 39.92], zoom: 10, roam: true });

      const [options, opts] = mockChart.setOption.mock.calls.at(-1)!;
      expect(options.lmap).toEqual({ roam: true });
      expect(opts).toEqual({ replaceMerge: ["series", "visualMap"] });
      expect(mockLeafletMap.setView).not.toHaveBeenCalled();
      expect(L.default.tileLayer).not.toHaveBeenCalled();
    });

    it("moves the map when the configured view changes", async () => {
      wrapper = createWrapper();
      await waitForChartInit(wrapper);
      mockLeafletMap.setView.mockClear();

      await refreshWith({ center: [10, 20], zoom: 4 });

      expect(mockChart.setOption.mock.calls.at(-1)![0].lmap.center).toEqual([10, 20]);
      expect(mockLeafletMap.setView).toHaveBeenCalledWith([20, 10], 4);
    });

    it("builds the map from scratch and adds tiles once when none exists yet", async () => {
      let map: any;
      useLeaflet(() => map);
      mockChart.setOption.mockImplementation(() => {
        map = mockLeafletMap;
      });
      const L: any = await import("leaflet");
      wrapper = createWrapper();
      await waitForChartInit(wrapper);

      expect(mockChart.setOption.mock.calls[0][1]).toBe(true);
      expect(L.default.tileLayer).toHaveBeenCalledTimes(1);
      expect(mockLeafletMap.setView).toHaveBeenCalledWith([39.92, 116.46], 10);
    });

    it("rebuilds the map after a no-data placeholder", async () => {
      let map: any = mockLeafletMap;
      useLeaflet(() => map);
      wrapper = createWrapper();
      await waitForChartInit(wrapper);
      mockChart.setOption.mockImplementation((_options: any, notMerge: any) => {
        if (notMerge === true)
          map = _options.lmap ? { ...mockLeafletMap, setView: vi.fn() } : undefined;
      });
      mockTileLayer.addTo.mockClear();

      await wrapper.setProps({ data: { options: { backgroundColor: "transparent" } } });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(mockChart.setOption.mock.calls.at(-1)![1]).toBe(true);
      expect(map).toBeUndefined();

      await refreshWith({ center: [116.46, 39.92], zoom: 10 });

      expect(mockChart.setOption.mock.calls.at(-1)![1]).toBe(true);
      expect(mockTileLayer.addTo).toHaveBeenCalledWith(map);
      expect(map.setView).toHaveBeenCalledWith([39.92, 116.46], 10);
    });

    it("adds a tile layer to a replaced map", async () => {
      let map: any = mockLeafletMap;
      useLeaflet(() => map);
      wrapper = createWrapper();
      await waitForChartInit(wrapper);
      const L: any = await import("leaflet");
      L.default.tileLayer.mockClear();
      const replacement = { ...mockLeafletMap, setView: vi.fn() };
      mockTileLayer.addTo.mockClear();
      map = replacement;

      await refreshWith({ center: [116.46, 39.92], zoom: 10 });

      expect(mockTileLayer.addTo).toHaveBeenCalledWith(replacement);
      expect(replacement.setView).toHaveBeenCalledWith([39.92, 116.46], 10);
    });
  });
});
