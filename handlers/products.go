/* ==========================================================================
   Package handlers — Product Catalog & Barcode Scanner API
   
   WHAT IT IS:
     This module manages the product inventory catalog:
     - Listing all active products and prices.
     - Creating new products with English and Tamil names, HSN codes, and variants.
     - Updating existing prices, MRP, and stock alert levels.
     - Deleting discontinued products.
     - Instant barcode lookup for hardware USB/Bluetooth barcode scanners.

   HOW IT WORKS:
     - HandleProducts():
         GET: Retrieves all products from SQLite sorted by category and volume.
         POST: Validates required name and price fields, then upserts the product.
     - HandleProductByID():
         GET: Fetches a single product by its unique alphanumeric ID.
         DELETE: Removes a product from the catalog table.
     - HandleProductByBarcode():
         GET: Performs an indexed search on the barcode column. When a barcode scanner
         reads an EAN/UPC code at the counter, this endpoint returns the product instantly
         to populate the cart in under 5 milliseconds.

   FLOW:
     Client Request -> Route Match -> Parameter Validation -> SQLite DB Query -> JSON Response
   ========================================================================== */

package handlers

import (
	"encoding/csv"
	"encoding/json"
	"fmt"
	"net/http"
	"siraazhi-pos/db"
	"strconv"
	"strings"
	"time"
)

// HandleProducts handles GET /api/products and POST /api/products.
// Flow: GET queries all products -> encodes to JSON. POST decodes body -> validates fields -> saves to DB.
func HandleProducts(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		products, err := db.GetProducts()
		if err != nil {
			ErrorJSON(w, http.StatusInternalServerError, "Failed to fetch products: "+err.Error())
			return
		}
		JSON(w, http.StatusOK, products)

	case http.MethodPost:
		var p db.Product
		if err := json.NewDecoder(r.Body).Decode(&p); err != nil {
			ErrorJSON(w, http.StatusBadRequest, "Invalid product payload")
			return
		}
		if strings.TrimSpace(p.NameEn) == "" || p.Price < 0 {
			ErrorJSON(w, http.StatusBadRequest, "Name (English) and non-negative price are required")
			return
		}
		if p.MRP < p.Price {
			p.MRP = p.Price
		}
		if p.Unit == "" {
			p.Unit = "Bottle"
		}
		if err := db.SaveProduct(p); err != nil {
			ErrorJSON(w, http.StatusInternalServerError, "Failed to save product: "+err.Error())
			return
		}
		JSON(w, http.StatusOK, map[string]interface{}{"ok": true, "product": p})

	default:
		ErrorJSON(w, http.StatusMethodNotAllowed, "Method not allowed")
	}
}

// HandleProductByID handles GET/DELETE /api/products/{id}.
// Flow: Extracts ID from URL path -> runs DB query or delete -> returns product or success boolean.
func HandleProductByID(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimPrefix(r.URL.Path, "/api/products/")
	if id == "" {
		ErrorJSON(w, http.StatusBadRequest, "Missing product ID")
		return
	}

	switch r.Method {
	case http.MethodGet:
		p, err := db.GetProductByID(id)
		if err != nil {
			ErrorJSON(w, http.StatusNotFound, "Product not found")
			return
		}
		JSON(w, http.StatusOK, p)

	case http.MethodDelete:
		if err := db.DeleteProduct(id); err != nil {
			ErrorJSON(w, http.StatusInternalServerError, "Failed to delete product: "+err.Error())
			return
		}
		JSON(w, http.StatusOK, map[string]bool{"ok": true})

	default:
		ErrorJSON(w, http.StatusMethodNotAllowed, "Method not allowed")
	}
}

// HandleProductByBarcode handles GET /api/products/barcode/{code}.
// Flow: Extracts barcode from path -> queries products table by barcode -> returns matching product for POS cart.
func HandleProductByBarcode(w http.ResponseWriter, r *http.Request) {
	code := strings.TrimPrefix(r.URL.Path, "/api/products/barcode/")
	if code == "" {
		ErrorJSON(w, http.StatusBadRequest, "Missing barcode")
		return
	}
	p, err := db.GetProductByBarcode(code)
	if err != nil {
		ErrorJSON(w, http.StatusNotFound, "Product with barcode not found")
		return
	}
	JSON(w, http.StatusOK, p)
}

// HandleProductsImportCSV handles POST /api/products/import to bulk-import products from CSV text.
func HandleProductsImportCSV(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		ErrorJSON(w, http.StatusMethodNotAllowed, "Method not allowed")
		return
	}
	var req struct {
		CSV string `json:"csv"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || strings.TrimSpace(req.CSV) == "" {
		ErrorJSON(w, http.StatusBadRequest, "CSV content is required")
		return
	}

	reader := csv.NewReader(strings.NewReader(strings.TrimPrefix(req.CSV, "\uFEFF")))
	reader.TrimLeadingSpace = true
	rows, err := reader.ReadAll()
	if err != nil || len(rows) < 2 {
		ErrorJSON(w, http.StatusBadRequest, "Invalid CSV or missing data rows (expected header + at least 1 row)")
		return
	}

	headerIdx := map[string]int{}
	for i, col := range rows[0] {
		key := strings.ToLower(strings.TrimSpace(col))
		key = strings.ReplaceAll(key, " ", "")
		key = strings.ReplaceAll(key, "_", "")
		headerIdx[key] = i
	}
	colVal := func(row []string, keys ...string) string {
		for _, k := range keys {
			if idx, ok := headerIdx[k]; ok && idx < len(row) {
				return strings.TrimSpace(row[idx])
			}
		}
		return ""
	}
	parseNum := func(val string, def float64) float64 {
		if val == "" {
			return def
		}
		n, err := strconv.ParseFloat(val, 64)
		if err != nil {
			return def
		}
		return n
	}

	imported := 0
	skipped := 0
	for i, row := range rows[1:] {
		nameEn := colVal(row, "nameen", "name", "productname", "itemname")
		price := parseNum(colVal(row, "price", "rate", "sellingprice"), 0)
		if nameEn == "" || price <= 0 {
			skipped++
			continue
		}
		id := colVal(row, "id", "sku")
		if id == "" {
			slug := strings.ToLower(strings.ReplaceAll(nameEn, " ", ""))
			if len(slug) > 12 {
				slug = slug[:12]
			}
			id = fmt.Sprintf("imp_%s_%d_%d", slug, time.Now().Unix()%10000, i+1)
		}
		cat := colVal(row, "category", "cat")
		if cat == "" {
			cat = "General"
		}
		unit := colVal(row, "unit", "uom")
		if unit == "" {
			unit = "Pcs"
		}
		mrp := parseNum(colVal(row, "mrp"), price)
		p := db.Product{
			ID:         id,
			Category:   cat,
			CategoryTa: colVal(row, "categoryta"),
			Variant:    colVal(row, "variant", "size", "pack"),
			NameEn:     nameEn,
			NameTa:     colVal(row, "nameta", "tamilname"),
			HSN:        colVal(row, "hsn", "hsncode"),
			Barcode:    colVal(row, "barcode", "ean"),
			GSTPct:     parseNum(colVal(row, "gstpct", "gst", "tax"), 0),
			Price:      price,
			MRP:        mrp,
			Stock:      parseNum(colVal(row, "stock", "qty", "openingstock"), 0),
			LowAlert:   parseNum(colVal(row, "lowalert", "minstock"), 5),
			Unit:       unit,
		}
		if err := db.SaveProduct(p); err != nil {
			skipped++
			continue
		}
		imported++
	}
	JSON(w, http.StatusOK, map[string]interface{}{
		"ok":       true,
		"imported": imported,
		"skipped":  skipped,
	})
}

// HandleProductsClearSample handles POST /api/products/clear-sample to wipe starter products when no bills exist.
func HandleProductsClearSample(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		ErrorJSON(w, http.StatusMethodNotAllowed, "Method not allowed")
		return
	}
	cleared, err := db.ClearProductsIfNoBills()
	if err != nil {
		ErrorJSON(w, http.StatusInternalServerError, "Failed to clear sample catalog: "+err.Error())
		return
	}
	JSON(w, http.StatusOK, map[string]interface{}{
		"ok":      true,
		"cleared": cleared,
	})
}
